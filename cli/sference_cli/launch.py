"""Launch external agent tools against the Sference API."""

from __future__ import annotations

import copy
import json
import os
import re
import shutil
import socket
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

import typer

from . import __version__, cursor_config, update_notice
from ._discovery import (
    AUTO_COMPACT_WINDOW_ENV_KEY,
    DEFAULT_AUTO_COMPACT_WINDOW,
    DISCOVERY_ENV_KEY,
    WINDOW_ENFORCEMENT_ENV_KEY,
    fetch_sference_model_entries,
    prime_picker_cache,
)
from .device_auth import DeviceAuthError, control_request
from .settings import (
    DEFAULT_API_BASE_URL,
    DEFAULT_MODEL,
    resolve_api_base_url,
    resolve_model,
    resolve_openai_base_url,
)

# Tag on API keys the cursor launcher provisions, so users can find them in
# Console → API Keys (and we can reconcile them later).
CURSOR_API_KEY_TAG = "sference-cli-cursor"


def _launcher_credential() -> str:
    """The credential a launched tool runs on; exits with guidance when there is none."""
    from sference_cli.main import _ensure_api_credential, _read_token

    _ensure_api_credential()
    api_key = _read_token()
    if api_key is None:
        raise typer.Exit(code=1)
    return api_key


def _optional_launcher_credential() -> str | None:
    """This CLI's credential, if any. For tools that can also sign in on their own."""
    from sference_cli.main import _read_token

    return _read_token()


def _forwarded_args(ctx: typer.Context) -> list[str]:
    """Args after the launcher's own options, minus a leading ``--`` separator."""
    forwarded = list(ctx.args)
    if forwarded and forwarded[0] == "--":
        forwarded = forwarded[1:]
    return forwarded


def _exec(binary: str, cmd: list[str], env: dict[str, str]) -> None:
    """Replace this process with the tool (Windows has no exec; wait and mirror its exit code)."""
    # An inherited value is dropped first, on every platform: a launcher started
    # from inside a tool that was itself launched with a notice must not pass the
    # old one on.
    env = {k: v for k, v in env.items() if k != update_notice.NOTICE_ENV}
    if sys.platform == "win32":
        raise SystemExit(subprocess.call(cmd, env=env))
    # exec never returns to main(), so its update notice would never run for
    # people who only use the launchers. Say it here, before the tool starts.
    # pi redraws the terminal and wipes the printed line, so it also travels in
    # the environment for the pi extension to show inside pi.
    notice = update_notice.pending_notice(__version__)
    if notice:
        update_notice.emit(notice)
        env[update_notice.NOTICE_ENV] = notice
    os.execvpe(binary, cmd, env)


def find_claude_executable() -> str | None:
    return shutil.which("claude")


def find_pi_executable() -> str | None:
    return shutil.which("pi")


def build_claude_env(
    *,
    api_key: str,
    base_url: str,
    model: str,
    enable_tool_search: bool,
) -> dict[str, str]:
    env = os.environ.copy()
    env["ANTHROPIC_BASE_URL"] = base_url
    env["ANTHROPIC_AUTH_TOKEN"] = api_key
    env["ANTHROPIC_MODEL"] = model
    # Subagents and background calls resolve model aliases (opus/sonnet/haiku/fable)
    # independently of ANTHROPIC_MODEL; pin every alias to the catalog model so no
    # request goes out with a claude-* model id the API can't serve.
    env["ANTHROPIC_DEFAULT_OPUS_MODEL"] = model
    env["ANTHROPIC_DEFAULT_SONNET_MODEL"] = model
    env["ANTHROPIC_DEFAULT_HAIKU_MODEL"] = model
    env["ANTHROPIC_DEFAULT_FABLE_MODEL"] = model
    env["CLAUDE_CODE_SUBAGENT_MODEL"] = model
    # Deprecated alias for ANTHROPIC_DEFAULT_HAIKU_MODEL; still read by older
    # Claude Code versions, and a user-set value would leak a claude-* id.
    env["ANTHROPIC_SMALL_FAST_MODEL"] = model
    # Claude Code prefers AUTH_TOKEN; drop API_KEY to avoid precedence confusion.
    env.pop("ANTHROPIC_API_KEY", None)
    # Gateway model discovery: the picker reads the primed cache (written
    # before exec) without any further credential.
    env[DISCOVERY_ENV_KEY] = "1"
    # Sference catalog ids are "unknown" to Claude Code, which would clamp
    # them to a 200k window; let the auto-compact window below apply instead
    # (catalog models serve 1M).
    env[WINDOW_ENFORCEMENT_ENV_KEY] = "1"
    env.setdefault(AUTO_COMPACT_WINDOW_ENV_KEY, DEFAULT_AUTO_COMPACT_WINDOW)
    if enable_tool_search:
        env["ENABLE_TOOL_SEARCH"] = "true"
    else:
        env.pop("ENABLE_TOOL_SEARCH", None)
    return env


def build_claude_settings_json(env: dict[str, str]) -> str:
    """The launcher's env block as a ``--settings`` JSON string.

    Why not just the process env: a settings.json ``env`` entry (e.g. written
    by sference-switch's ``claude on``) beats the process environment per key,
    so a switch-managed machine would silently re-route the session through
    the switch. ``--settings`` loads AFTER user settings and wins per key.

    ANTHROPIC_AUTH_TOKEN is deliberately EXCLUDED: argv is visible to every
    process on the machine (``ps``), and nothing in a settings.json env block
    competes for that key — the process env carries it safely alone.
    """
    keys = (
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_MODEL",
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        "ANTHROPIC_DEFAULT_FABLE_MODEL",
        "CLAUDE_CODE_SUBAGENT_MODEL",
        "ANTHROPIC_SMALL_FAST_MODEL",
        DISCOVERY_ENV_KEY,
        WINDOW_ENFORCEMENT_ENV_KEY,
        AUTO_COMPACT_WINDOW_ENV_KEY,
        "ENABLE_TOOL_SEARCH",
    )
    return json.dumps({"env": {k: env[k] for k in keys if k in env}})


def launch_claude_code(
    *,
    api_key: str,
    base_url: str,
    model: str,
    model_entries: list[dict],
    enable_tool_search: bool,
    claude_args: list[str],
    dry_run: bool,
) -> None:
    claude_bin = find_claude_executable()
    if claude_bin is None:
        typer.echo(
            "Claude Code CLI not found on PATH.\n"
            "Install from https://docs.anthropic.com/en/docs/claude-code "
            "and ensure the `claude` command is available.",
            err=True,
        )
        raise typer.Exit(code=1)

    env = build_claude_env(
        api_key=api_key,
        base_url=base_url,
        model=model,
        enable_tool_search=enable_tool_search,
    )
    settings_json = build_claude_settings_json(env)
    cmd = [claude_bin, "--settings", settings_json, *claude_args]

    if dry_run:
        typer.echo(f"ANTHROPIC_BASE_URL={env['ANTHROPIC_BASE_URL']}")
        typer.echo(f"ANTHROPIC_MODEL={env['ANTHROPIC_MODEL']}")
        for alias_var in (
            "ANTHROPIC_DEFAULT_OPUS_MODEL",
            "ANTHROPIC_DEFAULT_SONNET_MODEL",
            "ANTHROPIC_DEFAULT_HAIKU_MODEL",
            "ANTHROPIC_DEFAULT_FABLE_MODEL",
            "CLAUDE_CODE_SUBAGENT_MODEL",
        ):
            typer.echo(f"{alias_var}={env[alias_var]}")
        typer.echo("ANTHROPIC_AUTH_TOKEN=<redacted>")
        typer.echo(f"{DISCOVERY_ENV_KEY}=1")
        typer.echo(f"{WINDOW_ENFORCEMENT_ENV_KEY}=1")
        typer.echo(f"{AUTO_COMPACT_WINDOW_ENV_KEY}={env[AUTO_COMPACT_WINDOW_ENV_KEY]}")
        typer.echo(f"picker cache: {len(model_entries)} model(s) to prime")
        if enable_tool_search:
            typer.echo("ENABLE_TOOL_SEARCH=true")
        typer.echo(f"--settings {settings_json}")
        typer.echo(f"command: {claude_bin} --settings <json> {' '.join(claude_args)}")
        return

    # Prime the picker's discovery cache before exec. Warn-only: a failed
    # prime costs the /model entries, not the session.
    try:
        cache_path = prime_picker_cache(model_entries, base_url)
        typer.echo(
            f"sference: /model picker cache primed ({len(model_entries)} model(s) -> {cache_path})",
            err=True,
        )
    except (OSError, ValueError, TypeError) as e:
        typer.echo(
            f"sference: warning: could not prime the /model picker cache: {e}", err=True
        )

    _exec(claude_bin, cmd, env)


# The pi extension ships as the npm package `@sference/pi` (the sference
# npm organization's scope — unscoped packages cannot be org-owned), published in
# lockstep with this CLI: same version number, released by the same
# `cli-v<version>` tag. The launcher installs it without a version pin, so
# `pi update --extensions` can move the extension forward independently of
# this CLI (pi stores npm sources verbatim and identifies packages by name,
# so the spec replaces any versioned declaration of the same package).
PI_PACKAGE = "@sference/pi"
PI_PACKAGE_SPEC = f"npm:{PI_PACKAGE}"
PI_DEFAULT_MODEL = "deepseek-v4.1-flash-1214"
# Directory that pre-npm launchers (<= 0.7.0) bundled the extension into.
# It still exists on machines that used them; the digest marker identifies
# the copy this CLI wrote, which the launcher retires once the npm package
# is declared. Without the marker the directory is the user's own and is left
# alone (the extension's load guard keeps the two from double-registering).
PI_LEGACY_EXTENSION_DIR = "sference"
PI_EXTENSION_MARKER = ".sference-cli-managed"
# `pi install` shells out to npm; bound the wait so a stuck network cannot
# hang the launcher. Installing one small dependency-free package is quick;
# the bound only catches pathological cases.
PI_INSTALL_TIMEOUT_S = 300


def _pi_short_id(catalog_id: str) -> str:
    """Match the extension's shortId for a catalog id, not an explicit Pi id."""
    return catalog_id.rsplit("/", 1)[-1].lower()


def _pi_agent_dir() -> Path:
    agent_dir = os.environ.get("PI_CODING_AGENT_DIR")
    return Path(agent_dir).expanduser() if agent_dir else Path.home() / ".pi" / "agent"


def _pi_models_json_path() -> Path:
    return _pi_agent_dir() / "models.json"


def _pi_settings_path() -> Path:
    return _pi_agent_dir() / "settings.json"


def _pi_package_sources() -> list[str]:
    """Package sources declared in pi's settings.json, as pi wrote them."""
    try:
        data = json.loads(_pi_settings_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    entries = data.get("packages") if isinstance(data, dict) else None
    sources: list[str] = []
    for entry in entries if isinstance(entries, list) else []:
        if isinstance(entry, str):
            sources.append(entry)
        elif isinstance(entry, dict) and isinstance(entry.get("source"), str):
            sources.append(entry["source"])
    return sources


def _legacy_extension_dir() -> Path:
    return _pi_agent_dir() / "extensions" / PI_LEGACY_EXTENSION_DIR


def _retire_managed_legacy_extension() -> None:
    """Delete the bundled copy pre-npm launchers installed, but only ours."""
    target = _legacy_extension_dir()
    try:
        if (target / PI_EXTENSION_MARKER).is_file():
            shutil.rmtree(target, ignore_errors=True)
    except OSError:
        pass  # unreadable or vanishing concurrently; the next launch retries


def ensure_pi_extension(pi_bin: str) -> str:
    """Make sure pi loads the sference extension from the npm package.

    Returns "current" (the package is already declared), "installed"
    (declaration added or upgraded), or a "kept" variant when `pi install`
    failed and something already installed keeps serving pi: "kept-decl"
    (an existing @sference/pi declaration), "kept-local" (the legacy copy
    this CLI wrote) or "kept-user-local" (a directory the user maintains).
    Exits instead when the extension cannot be installed at all — pi would
    have no sference provider to run with.
    """
    sources = _pi_package_sources()
    if PI_PACKAGE_SPEC in sources:
        _retire_managed_legacy_extension()
        return "current"
    # A versioned declaration (a manual pin, or a pre-0.9.0 launcher's)
    # still names this package; pi replaces it by name on install.
    older = [source for source in sources if source.startswith(f"npm:{PI_PACKAGE}@")]
    try:
        result = subprocess.run(
            [pi_bin, "install", PI_PACKAGE_SPEC],
            capture_output=True,
            check=False,
            text=True,
            timeout=PI_INSTALL_TIMEOUT_S,
        )
    except (OSError, subprocess.TimeoutExpired) as e:
        result = None
        failure = str(e)
    if result is not None and result.returncode == 0:
        # pi identifies packages by name, so the install replaces a
        # versioned declaration; clean it up anyway in case pi ever leaves
        # it behind.
        for source in older:
            if source in _pi_package_sources():
                subprocess.run(
                    [pi_bin, "remove", source],
                    capture_output=True,
                    timeout=60,
                    check=False,
                )
        _retire_managed_legacy_extension()
        return "installed"
    if older:
        typer.echo(
            f"sference: could not update the pi extension to {PI_PACKAGE_SPEC}; "
            f"keeping {older[0]} for now",
            err=True,
        )
        return "kept-decl"
    legacy = _legacy_extension_dir()
    if (legacy / PI_EXTENSION_MARKER).is_file():
        typer.echo(
            f"sference: could not install the pi extension ({PI_PACKAGE_SPEC}); the "
            "existing local copy stays in place",
            err=True,
        )
        return "kept-local"
    if legacy.exists():
        typer.echo(
            f"sference: could not install the pi extension ({PI_PACKAGE_SPEC}); the "
            "local copy in the extensions directory stays in place",
            err=True,
        )
        return "kept-user-local"
    message = f"sference: could not install the pi extension ({PI_PACKAGE_SPEC})."
    if result is None:
        message += f"\n{failure}"
    else:
        tail = (result.stderr or result.stdout or "").strip().splitlines()
        if tail:
            message += f"\n{tail[-1]}"
    typer.echo(
        message + "\nThe package comes from npm; check the network and retry. "
        "pi needs it to provide the sference models.",
        err=True,
    )
    raise typer.Exit(code=1)


def _remove_launcher_pi_provider() -> bool:
    """Drop the ``sference`` provider fields earlier launchers wrote to models.json.

    They held a static model list (which an extension provider replaces) and
    a plaintext copy of the credential. User keys such as ``modelOverrides``
    stay. Returns whether the file changed.
    """
    path = _pi_models_json_path()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    providers = data.get("providers") if isinstance(data, dict) else None
    block = providers.get("sference") if isinstance(providers, dict) else None
    if not isinstance(block, dict):
        return False
    # Only the extension has the live catalog and knows which short ids
    # collide. Never move or merge a user's override onto another model.
    overrides = block.get("modelOverrides")
    if isinstance(overrides, dict):
        for key in overrides:
            # A lowercase lab-qualified id may be valid. Mixed case never is.
            if key != key.lower():
                typer.echo(
                    f"sference: {path}: modelOverrides key {key!r} won't apply. "
                    f"Use the exact id from /model (usually {_pi_short_id(key)!r}).",
                    err=True,
                )
    stale = [key for key in ("api", "baseUrl", "apiKey", "models") if key in block]
    if not stale:
        return False
    for key in stale:
        del block[key]
    if not block:
        del providers["sference"]
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    return True


def _pi_has_stored_credential() -> bool:
    """Whether pi's auth.json holds a Sference credential (an /login grant or a key)."""
    try:
        data = json.loads((_pi_agent_dir() / "auth.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return isinstance(data, dict) and isinstance(data.get("sference"), dict)


def launch_pi(
    *,
    api_key: str | None,
    base_url: str,
    model: str,
    pi_args: list[str],
    dry_run: bool,
) -> None:
    pi_bin = find_pi_executable()
    if pi_bin is None:
        typer.echo(
            "Pi CLI not found on PATH.\n"
            "Install from https://pi.dev/docs and ensure the `pi` command is available.",
            err=True,
        )
        raise typer.Exit(code=1)

    # `--models sference/**` scopes the /model picker (and Ctrl+P cycling) to
    # Sference, including lab-qualified ids when short names collide.
    cmd = [
        pi_bin,
        "--provider",
        "sference",
        "--model",
        model,
        "--models",
        "sference/**",
        *pi_args,
    ]
    stored = _pi_has_stored_credential()
    # Only an sk_ API key reaches pi. Anything else is a 24 h device JWT pi
    # cannot refresh: this CLI's SSO sign-in, or one exported in the shell (pi
    # would inherit it). Lending it made pi stop working a day later, and it
    # counts as "configured", so pi never offered its own /login sference.
    # The CLI's sign-in beats an exported key in _read_token, so an exported
    # sk_ key is only reached for here.
    api_key = next(
        (
            key
            for key in (api_key, (os.environ.get("SFERENCE_API_KEY") or "").strip())
            if key and key.startswith("sk_")
        ),
        None,
    )

    if dry_run:
        typer.echo(f"package: {PI_PACKAGE_SPEC} (pi update --extensions updates it)")
        typer.echo(f"SFERENCE_BASE_URL={base_url}")
        if stored:
            typer.echo("credential: pi's stored Sference login")
        elif api_key:
            typer.echo("SFERENCE_API_KEY=<redacted>")
        else:
            typer.echo("credential: none (run /login sference in pi)")
        typer.echo(f"command: {' '.join(cmd)}")
        return

    status = ensure_pi_extension(pi_bin)
    if status == "installed":
        typer.echo(
            f"sference: pi extension installed from npm ({PI_PACKAGE})", err=True
        )
    legacy = _legacy_extension_dir()
    if legacy.exists() and not (legacy / PI_EXTENSION_MARKER).is_file():
        typer.echo(
            f"note: {legacy} is a pre-npm copy this CLI did not install; the "
            f"{PI_PACKAGE} package takes precedence. Remove the directory to avoid "
            "loading the extension twice.",
            err=True,
        )
    # The static provider block is this launcher's own earlier state, so
    # migrate it whenever this launcher's extension is (or just became) the
    # active one; a user-maintained local copy owns its models.json keys too.
    if status in ("current", "installed", "kept-decl", "kept-local") and (
        _remove_launcher_pi_provider()
    ):
        typer.echo(
            f"sference: removed the static sference provider from {_pi_models_json_path()} "
            "(the extension registers it now)",
            err=True,
        )

    env = os.environ.copy()
    env["SFERENCE_BASE_URL"] = base_url
    # A login pi stored itself (auth.json) is what it should run on; otherwise
    # only the sk_ key chosen above.
    env.pop("SFERENCE_API_KEY", None)
    if not stored and api_key:
        env["SFERENCE_API_KEY"] = api_key
    elif not stored:
        # pi signs in on its own: the extension stages /login sference in
        # the editor, so one Enter gets pi a grant it refreshes itself.
        typer.echo(
            "sference: pi is not signed in yet. Press Enter on /login sference in pi "
            "to sign in with SSO (once; pi keeps the login fresh).",
            err=True,
        )

    _exec(pi_bin, cmd, env)


# The OpenCode plugin ships as the npm package `@sference/opencode`, published
# in lockstep with this CLI (same version number, released by the same
# `cli-v<version>` tag). The launcher installs it unpinned via `opencode plugin
# add @sference/opencode`, so `opencode plugin update` can move it forward
# independently of this CLI.
OPENCODE_PACKAGE = "@sference/opencode"
OPENCODE_DEFAULT_MODEL = "deepseek-v4.1-flash-1214"
OPENCODE_INSTALL_TIMEOUT_S = 300


def find_opencode_executable() -> str | None:
    return shutil.which("opencode")


def _opencode_config_dir() -> Path:
    xdg = os.environ.get("XDG_CONFIG_HOME")
    base = Path(xdg).expanduser() if xdg else Path.home() / ".config"
    return base / "opencode"


def _opencode_config_path() -> Path:
    return _opencode_config_dir() / "opencode.json"


def _opencode_data_dir() -> Path:
    xdg = os.environ.get("XDG_DATA_HOME")
    base = Path(xdg).expanduser() if xdg else Path.home() / ".local" / "share"
    return base / "opencode"


def _strip_jsonc(text: str) -> str:
    """Strip JSONC line/block comments and trailing commas outside string literals."""
    out: list[str] = []
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == '"':
            start = i
            i += 1
            while i < n:
                if text[i] == "\\" and i + 1 < n:
                    i += 2
                elif text[i] == '"':
                    i += 1
                    break
                else:
                    i += 1
            out.append(text[start:i])
        elif ch == "/" and i + 1 < n and text[i + 1] == "/":
            i += 2
            while i < n and text[i] != "\n":
                i += 1
        elif ch == "/" and i + 1 < n and text[i + 1] == "*":
            i += 2
            while i + 1 < n and not (text[i] == "*" and text[i + 1] == "/"):
                i += 1
            i = min(i + 2, n)
        else:
            out.append(ch)
            i += 1
    return re.sub(r",(\s*[}\]])", r"\1", "".join(out))


def _opencode_plugin_sources() -> list[str]:
    """Plugin package specifiers declared in OpenCode's global config."""
    sources: list[str] = []
    for name in ("opencode.json", "opencode.jsonc"):
        path = _opencode_config_dir() / name
        try:
            raw = path.read_text(encoding="utf-8")
            data = json.loads(_strip_jsonc(raw) if name.endswith(".jsonc") else raw)
        except (OSError, ValueError):
            continue
        entries = data.get("plugins") if isinstance(data, dict) else None
        for entry in entries if isinstance(entries, list) else []:
            if isinstance(entry, str):
                sources.append(entry)
            elif isinstance(entry, dict) and isinstance(entry.get("package"), str):
                sources.append(entry["package"])
    return sources


def ensure_opencode_plugin(opencode_bin: str) -> str:
    """Make sure OpenCode loads the Sference plugin from npm.

    Returns "current" (already declared), "installed" (added or updated), or
    "kept-decl" (network failed while a versioned declaration stays in place).
    Exits when the plugin cannot be installed at all.
    """
    sources = _opencode_plugin_sources()
    if OPENCODE_PACKAGE in sources:
        return "current"
    older = [source for source in sources if source.startswith(f"{OPENCODE_PACKAGE}@")]
    try:
        result = subprocess.run(
            [opencode_bin, "plugin", "add", OPENCODE_PACKAGE],
            capture_output=True,
            check=False,
            text=True,
            timeout=OPENCODE_INSTALL_TIMEOUT_S,
        )
    except (OSError, subprocess.TimeoutExpired) as e:
        result = None
        failure = str(e)
    if result is not None and result.returncode == 0:
        for source in older:
            if source in _opencode_plugin_sources():
                subprocess.run(
                    [opencode_bin, "plugin", "remove", source],
                    capture_output=True,
                    timeout=60,
                    check=False,
                )
        return "installed"
    if older:
        typer.echo(
            f"sference: could not update the opencode plugin to {OPENCODE_PACKAGE}; "
            f"keeping {older[0]} for now",
            err=True,
        )
        return "kept-decl"
    message = f"sference: could not install the opencode plugin ({OPENCODE_PACKAGE})."
    if result is None:
        message += f"\n{failure}"
    else:
        tail = (result.stderr or result.stdout or "").strip().splitlines()
        if tail:
            message += f"\n{tail[-1]}"
    typer.echo(
        message + "\nThe package comes from npm; check the network and retry. "
        "opencode needs it to provide the sference models.",
        err=True,
    )
    raise typer.Exit(code=1)


def _read_opencode_config() -> tuple[Path, dict]:
    """Load ``opencode.json`` if it exists, refusing to touch an unparseable file."""
    path = _opencode_config_path()
    if not path.exists():
        return path, {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        typer.echo(
            f"Could not parse existing opencode config at {path} as JSON.\n"
            "Refusing to overwrite your opencode config. Fix or remove the "
            "file and re-run.",
            err=True,
        )
        raise typer.Exit(code=1)
    if not isinstance(data, dict):
        typer.echo(
            f"Existing opencode config at {path} is not a JSON object.\n"
            "Refusing to overwrite your opencode config.",
            err=True,
        )
        raise typer.Exit(code=1)
    return path, data


def _sync_opencode_config(*, model: str) -> tuple[Path, bool]:
    """Set the default Sference model and retire any legacy v1 static provider block.

    Preserves all other user config (plugins, other providers, keybinds, theme).
    Refuses to overwrite an unparseable config file.
    """
    path, data = _read_opencode_config()

    removed_legacy = False
    legacy_providers = data.get("provider")
    if isinstance(legacy_providers, dict) and "sference" in legacy_providers:
        del legacy_providers["sference"]
        if not legacy_providers:
            del data["provider"]
        removed_legacy = True

    data["model"] = f"sference/{model}"

    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return path, removed_legacy


def _opencode_has_stored_credential() -> bool:
    """Whether OpenCode's SQLite credential store holds a Sference credential."""
    db_path = _opencode_data_dir() / "opencode.db"
    if not db_path.is_file():
        return False
    try:
        with sqlite3.connect(f"file:{db_path}?mode=ro", uri=True) as conn:
            row = conn.execute(
                "SELECT 1 FROM credential WHERE integration_id = ? LIMIT 1",
                ("sference",),
            ).fetchone()
            return row is not None
    except sqlite3.Error:
        return False


def launch_opencode(
    *,
    api_key: str | None,
    base_url: str,
    model: str,
    opencode_args: list[str],
    dry_run: bool,
) -> None:
    opencode_bin = find_opencode_executable()
    if opencode_bin is None:
        typer.echo(
            "opencode not found on PATH.\n"
            "Install from https://opencode.ai/docs and ensure the `opencode` command is available.",
            err=True,
        )
        raise typer.Exit(code=1)

    cmd = [opencode_bin, *opencode_args]
    stored = _opencode_has_stored_credential()
    # Only an sk_ API key reaches opencode; never lend the CLI's 24 h device
    # JWT (opencode cannot refresh it, and it would suppress opencode's own
    # SSO sign-in).
    api_key = next(
        (
            key
            for key in (api_key, (os.environ.get("SFERENCE_API_KEY") or "").strip())
            if key and key.startswith("sk_")
        ),
        None,
    )

    if dry_run:
        typer.echo(f"package: {OPENCODE_PACKAGE} (opencode plugin update updates it)")
        typer.echo(f"SFERENCE_BASE_URL={base_url}")
        typer.echo(f"model: sference/{model}")
        if stored:
            typer.echo("credential: opencode's stored Sference login")
        elif api_key:
            typer.echo("SFERENCE_API_KEY=<redacted>")
        else:
            typer.echo(
                "credential: none (run `opencode auth login sference` or /connect)"
            )
        typer.echo(f"command: {' '.join(cmd)}")
        return

    # Validate existing opencode.json before installing anything so a broken
    # config is refused cleanly instead of being mutated or misreported as an
    # install failure.
    _read_opencode_config()
    status = ensure_opencode_plugin(opencode_bin)
    if status == "installed":
        typer.echo(
            f"sference: opencode plugin installed from npm ({OPENCODE_PACKAGE})",
            err=True,
        )
    config_path, removed_legacy = _sync_opencode_config(model=model)
    if removed_legacy:
        typer.echo(
            f"sference: removed the legacy static sference provider from {config_path} "
            "(the plugin registers it now)",
            err=True,
        )

    env = os.environ.copy()
    env["SFERENCE_BASE_URL"] = base_url
    env.pop("SFERENCE_API_KEY", None)
    if not stored and api_key:
        env["SFERENCE_API_KEY"] = api_key
    elif not stored:
        typer.echo(
            "sference: opencode is not signed in yet. Run `/connect` in opencode "
            "(or `opencode auth login sference`) to sign in with SSO.",
            err=True,
        )

    _exec(opencode_bin, cmd, env)


def find_codex_executable() -> str | None:
    return shutil.which("codex")


# Codex's own config may pin an effort Sference rejects (e.g. a level only
# OpenAI models accept), so the launcher always sets one. Forwarded
# ``-c model_reasoning_effort=...`` args come later on the command line and win.
CODEX_DEFAULT_REASONING_EFFORT = "medium"


def _toml_value(value: object) -> str:
    """Render a ``codex -c key=value`` value; Codex parses the right-hand side as TOML.

    A JSON string literal is a valid TOML basic string (and JSON ``true``/``false``
    and integers are valid TOML), so ``json.dumps`` covers every value we pass.
    """
    return json.dumps(value)


# Fields of a Codex catalog entry that switch on modes Sference's /v1/responses
# cannot serve. Set on every generated entry, whatever the template says:
# responses-lite moves the tools into an ``additional_tools`` input item, a
# freeform ``apply_patch`` is a non-function (custom) tool, and websockets,
# hosted search and service tiers are OpenAI-only.
_CODEX_CATALOG_ENTRY_OVERRIDES: dict = {
    "use_responses_lite": False,
    "apply_patch_tool_type": None,
    "prefer_websockets": False,
    "supports_search_tool": False,
    "service_tiers": [],
    "additional_speed_tiers": [],
    "default_service_tier": None,
    "upgrade": None,
    "availability_nux": None,
    "visibility": "list",
}


def bundled_codex_catalog(codex_bin: str) -> list[dict] | None:
    """The model catalog shipped with the installed Codex, or None if unavailable.

    Read from ``codex debug models --bundled`` at launch rather than vendored, so the
    generated entries always match the schema of the Codex version being launched.
    """
    try:
        proc = subprocess.run(
            [codex_bin, "debug", "models", "--bundled"],
            capture_output=True,
            text=True,
            timeout=30,
            check=True,
        )
        models = json.loads(proc.stdout).get("models")
    except (OSError, subprocess.SubprocessError, ValueError, AttributeError):
        return None
    return models if isinstance(models, list) else None


def codex_catalog_template(models: list[dict]) -> dict | None:
    """The first bundled entry Codex doesn't run in a GPT-only mode, or None."""
    for entry in models:
        if (
            isinstance(entry, dict)
            and not entry.get("use_responses_lite")
            and not entry.get("tool_mode")
            and not entry.get("multi_agent_version")
        ):
            return entry
    return None


def build_codex_model_catalog(template: dict, entries: list[dict]) -> dict:
    """A Codex ``model_catalog_json`` listing only the Sference models in ``entries``.

    Without it Codex offers ``spawn_agent`` its bundled OpenAI models, and a sub-agent
    started on one of them (e.g. ``gpt-6-luna``) sends Sference a model id and a
    responses-lite request shape it cannot serve. Each entry is a copy of
    ``template`` (Codex's own entry, for its base instructions and tool settings)
    with the GPT-only modes switched off and the Sference model's name, context
    window and image input filled in.
    """
    models = []
    for priority, entry in enumerate(entries, start=1):
        caps = entry.get("capabilities") or {}
        image_in = bool((caps.get("image_input") or {}).get("supported", False))
        name = entry.get("display_name") or entry["id"]
        model = {
            **copy.deepcopy(template),
            **_CODEX_CATALOG_ENTRY_OVERRIDES,
            "slug": entry["id"],
            "display_name": name,
            "description": f"{name} on Sference",
            "input_modalities": ["text", "image"] if image_in else ["text"],
            "priority": priority,
        }
        if entry.get("context_tokens"):
            model["context_window"] = int(entry["context_tokens"])
            model["max_context_window"] = int(entry["context_tokens"])
        models.append(model)
    return {"models": models}


def codex_catalog_path() -> Path:
    return Path.home() / ".sference" / "codex" / "models.json"


def write_codex_catalog(catalog: dict) -> Path:
    """Write the catalog atomically (concurrent launches share the path)."""
    path = codex_catalog_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(catalog), encoding="utf-8")
    os.replace(tmp, path)
    return path


def build_codex_overrides(
    *, base_url: str, model: str, entry: dict | None, model_catalog: Path | None = None
) -> list[str]:
    """``-c`` overrides that point Codex at Sference for this process only.

    Passing the provider on the command line instead of editing
    ``~/.codex/config.toml`` leaves the user's Codex setup untouched for normal
    (OpenAI) sessions, and ``env_key`` keeps the API key off disk.

    Codex speaks only the Responses wire API, served by Sference's
    ``/v1/responses``, which takes function and ``namespace`` tools (Codex sends
    sub-agents and MCP servers as namespaces) but no hosted tools, so Codex's
    hosted ``web_search`` tool is switched off.

    ``model_provider`` applies to the whole session, so sub-agents spawned with
    ``spawn_agent`` also run on Sference. ``model_catalog`` (see
    :func:`build_codex_model_catalog`) replaces Codex's OpenAI model list with the
    Sference models, so a sub-agent either inherits ``model`` or picks another
    Sference model.
    """
    overrides = {
        "model_provider": "sference",
        "model_providers.sference.name": "Sference",
        "model_providers.sference.base_url": base_url,
        "model_providers.sference.env_key": "SFERENCE_API_KEY",
        "model_providers.sference.wire_api": "responses",
        "model_reasoning_effort": CODEX_DEFAULT_REASONING_EFFORT,
        "web_search": "disabled",
    }
    # Codex has no metadata for Sference models and falls back to a generic
    # context window; give it the real one so auto-compaction fires in time.
    if entry is not None and entry.get("context_tokens"):
        overrides["model_context_window"] = int(entry["context_tokens"])
    if model_catalog is not None:
        overrides["model_catalog_json"] = str(model_catalog)
    args: list[str] = []
    for key, value in overrides.items():
        args += ["-c", f"{key}={_toml_value(value)}"]
    return [*args, "--model", model]


def _codex_config_path() -> Path:
    home = os.environ.get("CODEX_HOME")
    return (
        Path(home) / "config.toml" if home else Path.home() / ".codex" / "config.toml"
    )


def _codex_pins_subagent_model() -> bool:
    """Whether the user's Codex config sets ``agents.default_subagent_model``.

    That model is always an OpenAI id (Codex rejects anything off its own list),
    and with the Sference provider it 400s every sub-agent. A line scan rather than
    a TOML parse: ``tomllib`` needs Python 3.11 and this only drives a warning.
    """
    try:
        text = _codex_config_path().read_text(encoding="utf-8")
    except OSError:
        return False
    return (
        re.search(r"^\s*(agents\.)?default_subagent_model\s*=", text, re.MULTILINE)
        is not None
    )


def launch_codex(
    *,
    api_key: str,
    base_url: str,
    model: str,
    codex_args: list[str],
    dry_run: bool,
) -> None:
    codex_bin = find_codex_executable()
    if codex_bin is None:
        typer.echo(
            "Codex CLI not found on PATH.\n"
            "Install from https://developers.openai.com/codex/cli "
            "(e.g. `npm i -g @openai/codex`) and ensure the `codex` command is available.",
            err=True,
        )
        raise typer.Exit(code=1)

    try:
        entry_list = fetch_sference_model_entries(base_url, api_key)
    except Exception:  # noqa: BLE001 - catalog is optional; fall back
        entry_list = []
    entries = {e["id"]: e for e in entry_list}

    catalog: dict | None = None
    if entry_list:
        bundled = bundled_codex_catalog(codex_bin)
        template = codex_catalog_template(bundled) if bundled else None
        if template is not None:
            catalog = build_codex_model_catalog(template, entry_list)
        else:
            typer.echo(
                "warning: could not read Codex's model catalog (`codex debug models --bundled`); "
                "sub-agents may be offered OpenAI models that Sference cannot serve.",
                err=True,
            )

    if _codex_pins_subagent_model():
        typer.echo(
            f"warning: {_codex_config_path()} sets agents.default_subagent_model, an OpenAI "
            "model Sference cannot serve; sub-agents will fail. Remove it to have "
            f"sub-agents inherit {model}.",
            err=True,
        )

    env = os.environ.copy()
    # model_providers.sference.env_key names this var; inject the resolved key
    # so no secret is persisted to disk.
    env["SFERENCE_API_KEY"] = api_key
    # A dry run reports the catalog path without writing it.
    catalog_path = None
    if catalog is not None:
        catalog_path = codex_catalog_path() if dry_run else write_codex_catalog(catalog)
    overrides = build_codex_overrides(
        base_url=base_url,
        model=model,
        entry=entries.get(model),
        model_catalog=catalog_path,
    )
    cmd = [codex_bin, *overrides, *codex_args]

    if dry_run:
        typer.echo(f"base_url: {base_url}")
        typer.echo("wire_api: responses (/v1/responses)")
        typer.echo(f"model: {model}")
        typer.echo("apiKey: $SFERENCE_API_KEY (injected at launch)")
        if catalog is not None:
            typer.echo(
                f"model_catalog_json: {catalog_path} ({len(catalog['models'])} Sference models)"
            )
        typer.echo(f"command: {' '.join(cmd)}")
        return

    _exec(codex_bin, cmd, env)


def _provision_cursor_api_key(base_url: str, jwt_token: str) -> dict:
    """Create a Sference API key for Cursor via the control plane.

    Uses the device-login JWT (``require_jwt_only`` on the server side); the
    returned plaintext is shown exactly once, so it goes straight into Cursor's
    settings database and the key id into the backup for ``off --revoke-key``.
    """
    name = f"sference-cli cursor ({socket.gethostname()})"
    try:
        status, body = control_request(
            base_url,
            "POST",
            "/control/v1/auth/api-keys",
            jwt_token,
            {"name": name, "tag": CURSOR_API_KEY_TAG},
        )
    except DeviceAuthError as exc:
        typer.echo(
            f"ERROR: could not create an API key for Cursor: {exc.description}",
            err=True,
        )
        raise typer.Exit(code=1) from None
    if status != 201 or not isinstance(body.get("plaintext"), str):
        detail = body.get("detail") if isinstance(body, dict) else None
        typer.echo(
            f"ERROR: could not create an API key for Cursor ({status}): {detail or body}",
            err=True,
        )
        raise typer.Exit(code=1)
    return {
        "id": str(body["id"]),
        "plaintext": body["plaintext"],
        "name": name,
        "tag": CURSOR_API_KEY_TAG,
    }


def _revoke_cursor_api_key(base_url: str, credential: str, key_id: str) -> bool:
    """Best-effort revoke of a key we provisioned. Needs a JWT (the endpoint is
    session-only); returns False (with a note) when the current credential is an
    API key, which cannot revoke."""
    if credential.startswith("sk_"):
        return False
    try:
        status, _ = control_request(
            base_url, "DELETE", f"/control/v1/auth/api-keys/{key_id}", credential
        )
    except DeviceAuthError:
        return False
    return status in (204, 404)


def _cursor_resolve_key(
    *,
    explicit: str | None,
    credential: str | None,
    backup: dict | None,
    plan_state: dict,
    base_url: str,
    dry_run: bool,
) -> tuple[str | None, dict | None, str]:
    """Pick the Sference key Cursor will use; never writes anything.

    Returns ``(key, provisioned, source_label)``. ``key`` is None only in a dry
    run that would provision (the placeholder is reported instead).
    """
    if explicit:
        return explicit, None, "--api-key"
    if credential is not None and credential.startswith("sk_"):
        return credential, None, "your Sference API key"
    # Reuse the key a previous `launch cursor` wrote, if Cursor hasn't moved or
    # replaced it (it migrates the row into its secret store on next start, so
    # this only fires before that first restart).
    row = plan_state.get("openai_key_row")
    if (
        row is not None
        and backup is not None
        and cursor_config.key_fingerprint(row)
        == backup.get("openai_key_row", {}).get("written_fingerprint")
    ):
        return row, None, "the Sference key already configured in Cursor"
    if dry_run:
        return None, None, "a new Sference API key (created at launch)"
    if credential is None:
        typer.echo(
            "No Sference credential available to create an API key with.\n"
            "Run `sference auth login`, or pass --api-key 'sk_...'.",
            err=True,
        )
        raise typer.Exit(code=1)
    provisioned = _provision_cursor_api_key(base_url, credential)
    return provisioned["plaintext"], provisioned, f"new API key '{provisioned['name']}'"


def _cursor_on(
    *,
    model: str | None,
    models: str | None,
    base_url: str | None,
    api_key: str | None,
    sference_only: bool,
    replace_existing_key: bool,
    force: bool,
    dry_run: bool,
) -> None:
    from sference_cli.main import _read_token

    config_dir = cursor_config.default_config_dir()
    db_path = cursor_config.state_db_path(config_dir)
    if not db_path.exists():
        typer.echo(
            f"Cursor settings not found at {db_path}.\n"
            "Install Cursor (https://cursor.com) and sign in once, then re-run.",
            err=True,
        )
        raise typer.Exit(code=1)

    resolved_base = resolve_api_base_url(base_url)
    openai_base_url = resolve_openai_base_url(base_url)
    credential = _read_token()
    backup = cursor_config.read_backup()

    conn = cursor_config.connect(config_dir)
    try:
        plan_state = cursor_config.read_plan_state(conn)
        reactive = cursor_config.read_reactive(conn)
        try:
            # A re-run while a previous `launch cursor` is still active: the key
            # already lives in Cursor's secret store (Cursor migrated the row we
            # wrote), so there is nothing to provision or write — and nothing to
            # refuse over, because the stored key is ours, not a foreign one.
            # An explicit --api-key opts out: the user is asking to CHANGE the key,
            # which is the normal path (and needs --replace-existing-key).
            already_on = (
                not replace_existing_key
                and api_key is None
                and backup is not None
                and reactive.get("useOpenAIKey") is True
                and reactive.get("openAIBaseUrl") == openai_base_url
            )
            if already_on:
                key, provisioned, key_source = (
                    None,
                    None,
                    "already configured in Cursor",
                )
            else:
                key, provisioned, key_source = _cursor_resolve_key(
                    explicit=api_key,
                    credential=credential,
                    backup=backup,
                    plan_state=plan_state,
                    base_url=resolved_base,
                    dry_run=dry_run,
                )
            cursor_config.preflight_on(
                config_dir,
                plan_state,
                api_key=key if key is not None else "",
                replace_existing_key=replace_existing_key,
                force=force,
                backup=backup,
                already_on=already_on,
            )

            default_model = resolve_model(model)
            if models:
                model_ids = [m.strip() for m in models.split(",") if m.strip()]
            else:
                fetch_key = key if key is not None else (credential or "")
                try:
                    entries = fetch_sference_model_entries(openai_base_url, fetch_key)
                    model_ids = [e["id"] for e in entries]
                except Exception as e:  # noqa: BLE001 - catalog is optional; fall back
                    typer.echo(
                        f"note: could not fetch the model catalog ({e}); registering only {default_model}.",
                        err=True,
                    )
                    model_ids = []
            if default_model not in model_ids:
                model_ids.append(default_model)

            # Validates the change set (raises for --sference-only without a
            # cached catalog) before anything is written; apply_on recomputes it.
            cursor_config.build_on_changes(
                reactive,
                openai_base_url=openai_base_url,
                model_ids=model_ids,
                default_model=default_model,
                sference_only=sference_only,
            )
        except cursor_config.CursorConfigError as exc:
            typer.echo(str(exc), err=True)
            raise typer.Exit(code=1) from None

        if dry_run:
            typer.echo(f"Cursor settings: {db_path}")
            typer.echo(f"openAIBaseUrl: {openai_base_url}")
            typer.echo("useOpenAIKey: true")
            typer.echo(f"default model: {default_model}")
            typer.echo(
                f"models added to the picker: {len(model_ids)} ({', '.join(model_ids)})"
            )
            if sference_only:
                typer.echo("sference-only: all Cursor-provided models disabled")
            typer.echo(f"key: <redacted> ({key_source})")
            if replace_existing_key:
                typer.echo(
                    "replace-existing-key: the currently saved OpenAI key is removed"
                )
            typer.echo("dry run: nothing was written")
            return

        keychain_deleted = False
        if replace_existing_key and cursor_config._keychain_item_present():
            keychain_deleted = cursor_config._keychain_delete()
            if not keychain_deleted:
                typer.echo(
                    "ERROR: could not remove the OpenAI key saved in your macOS Keychain "
                    "(Cursor shadows the settings database with it). Remove it in "
                    "Cursor Settings → Models, then re-run.",
                    err=True,
                )
                raise typer.Exit(code=1)

        new_backup = cursor_config.apply_on(
            conn,
            openai_base_url=openai_base_url,
            api_key=key,
            model_ids=model_ids,
            default_model=default_model,
            sference_only=sference_only,
            replace_existing_key=replace_existing_key,
        )
        if backup is not None:
            # The backup exists to restore the state before the FIRST `launch
            # cursor`; a re-run must not re-snapshot our own config as "prior".
            new_backup["reactive"] = backup["reactive"]
            if key is None:
                new_backup["openai_key_row"] = backup["openai_key_row"]
            else:
                new_backup["openai_key_row"]["existed"] = backup["openai_key_row"][
                    "existed"
                ]
        new_backup["provisioned_key"] = (
            {
                "id": provisioned["id"],
                "tag": provisioned["tag"],
                "name": provisioned["name"],
            }
            if provisioned
            else (backup or {}).get("provisioned_key")
        )
        new_backup["keychain_item_deleted"] = keychain_deleted
        path = cursor_config.write_backup(new_backup)
    finally:
        conn.close()

    typer.echo("Sference routing is ON for Cursor:")
    typer.echo(f"  base URL: {openai_base_url}")
    typer.echo(f"  default model: {default_model}")
    typer.echo(f"  picker: {len(model_ids)} Sference model(s) enabled")
    typer.echo(f"  key: {key_source}")
    typer.echo(f"  backup for `launch cursor off`: {path}")
    if cursor_config.cursor_running_pid(config_dir) is not None:
        typer.echo(
            "Cursor is running — fully restart it for the change to take effect."
        )
    else:
        typer.echo(f"Start Cursor: new chats use {default_model} on Sference.")


def _cursor_off(*, revoke_key: bool, force: bool, dry_run: bool) -> None:
    from sference_cli.main import _read_token

    config_dir = cursor_config.default_config_dir()
    db_path = cursor_config.state_db_path(config_dir)
    backup = cursor_config.read_backup()
    if backup is None:
        typer.echo(
            f"No `sference launch cursor` backup found at {cursor_config.backup_path()} — "
            "Sference routing was never turned on (or was already turned off).",
            err=True,
        )
        raise typer.Exit(code=1)
    if not db_path.exists():
        typer.echo(
            f"Cursor settings not found at {db_path}; nothing to restore.", err=True
        )
        raise typer.Exit(code=1)
    pid = cursor_config.cursor_running_pid(config_dir)
    if pid is not None and not force:
        typer.echo(
            f"Cursor is running (pid {pid}). Quit Cursor and re-run, or pass --force.",
            err=True,
        )
        raise typer.Exit(code=1)

    if dry_run:
        typer.echo(
            f"Would restore Cursor settings from {cursor_config.backup_path()} "
            f"(written {backup.get('written_at', 'unknown')})"
        )
        if revoke_key and backup.get("provisioned_key"):
            typer.echo(
                f"Would revoke API key '{backup['provisioned_key'].get('name')}'"
            )
        typer.echo("dry run: nothing was written")
        return

    conn = cursor_config.connect(config_dir)
    try:
        try:
            notes = cursor_config.apply_off(conn, backup)
        except cursor_config.CursorConfigError as exc:
            typer.echo(str(exc), err=True)
            raise typer.Exit(code=1) from None
    finally:
        conn.close()

    if revoke_key and backup.get("provisioned_key"):
        credential = _read_token()
        key_id = backup["provisioned_key"]["id"]
        revoke_base = backup.get("openai_base_url") or resolve_api_base_url(None)
        if credential is not None and _revoke_cursor_api_key(
            revoke_base, credential, key_id
        ):
            notes.append(f"Revoked API key '{backup['provisioned_key'].get('name')}'.")
        else:
            notes.append(
                f"Could not revoke API key '{backup['provisioned_key'].get('name')}' here — "
                "revoke it in Console → API Keys."
            )

    cursor_config.backup_path().unlink(missing_ok=True)
    typer.echo("Sference routing is OFF for Cursor (settings restored).")
    for note in notes:
        typer.echo(f"  note: {note}")
    if cursor_config.cursor_running_pid(config_dir) is not None:
        typer.echo(
            "Cursor is running — fully restart it for the change to take effect."
        )


def _cursor_status() -> None:
    config_dir = cursor_config.default_config_dir()
    db_path = cursor_config.state_db_path(config_dir)
    if not db_path.exists():
        typer.echo(f"Cursor settings not found at {db_path}.")
        raise typer.Exit(code=1)
    conn = cursor_config.connect(config_dir)
    try:
        plan_state = cursor_config.read_plan_state(conn)
        try:
            reactive = cursor_config.read_reactive(conn)
        except cursor_config.CursorConfigError as exc:
            typer.echo(str(exc), err=True)
            raise typer.Exit(code=1) from None
    finally:
        conn.close()
    backup = cursor_config.read_backup()
    ai = (
        reactive.get("aiSettings")
        if isinstance(reactive.get("aiSettings"), dict)
        else {}
    )
    base_url = reactive.get("openAIBaseUrl")
    use_key = reactive.get("useOpenAIKey") is True
    has_key = (
        plan_state["openai_key_row"] is not None
        or plan_state["secret_row_present"]
        or cursor_config._keychain_item_present()
    )
    routing_on = bool(use_key and base_url and has_key)

    membership = plan_state.get("membership") or "unknown"
    typer.echo(
        f"Cursor: {'signed in' if plan_state['signed_in'] else 'signed out'} (plan: {membership})"
    )
    typer.echo(f"Sference routing: {'ON' if routing_on else 'off'}")
    if base_url:
        typer.echo(f"  openAIBaseUrl: {base_url}")
    typer.echo(f"  useOpenAIKey: {use_key}")
    typer.echo(f"  saved key: {cursor_config.stored_key_situation(plan_state)}")
    composer = (ai.get("modelConfig") or {}).get("composer") or {}
    if composer.get("modelName"):
        typer.echo(f"  default model: {composer['modelName']}")
    added = ai.get("userAddedModels") or []
    if added:
        typer.echo(f"  custom models in picker: {', '.join(str(m) for m in added)}")
    if backup is not None:
        typer.echo(
            f"  `launch cursor off` backup: {cursor_config.backup_path()} (written {backup.get('written_at', 'unknown')})"
        )


def register_launch_commands(app: typer.Typer) -> None:
    launch_app = typer.Typer(
        help="Launch external tools configured for Sference.",
        invoke_without_command=True,
    )

    @launch_app.callback()
    def launch_root(ctx: typer.Context) -> None:
        if ctx.invoked_subcommand is None:
            typer.echo(ctx.get_help())
            raise typer.Exit(code=0)

    @launch_app.command(
        "claude",
        context_settings={"allow_extra_args": True, "ignore_unknown_options": True},
        help="Launch Claude Code against the Sference endpoint (gateway model discovery; no proxy).",
    )
    def claude(
        ctx: typer.Context,
        model: str | None = typer.Option(
            None,
            "--model",
            "-m",
            help=f"Pinned catalog model (default: SFERENCE_MODEL or {DEFAULT_MODEL}).",
        ),
        base_url: str | None = typer.Option(
            None,
            "--base-url",
            envvar="SFERENCE_BASE_URL",
            help=f"Sference API base URL (default: {DEFAULT_API_BASE_URL}).",
        ),
        models: str | None = typer.Option(
            None,
            "--models",
            help="Comma-separated catalog ids for the /model picker (default: live GET /v1/models).",
        ),
        enable_tool_search: bool = typer.Option(
            False,
            "--enable-tool-search",
            help="Set ENABLE_TOOL_SEARCH=true.",
        ),
        dry_run: bool = typer.Option(
            False,
            "--dry-run",
            help="Print the env config and command without launching anything.",
        ),
    ) -> None:
        """Run ``claude`` with Sference credentials.

        Points Claude Code at the Sference endpoint (native ``/v1/messages``)
        via ``ANTHROPIC_BASE_URL`` and enables gateway model discovery: the
        live catalog is primed into the picker cache before launch, so
        ``/model`` lists every Sference model the account can serve. No proxy,
        no mitmproxy. Unknown options and trailing args are forwarded to
        Claude Code, e.g. ``sference launch claude -p "fix the bug"``.
        """
        from sference_cli.main import (
            _ensure_api_credential,
            _read_device_credentials,
            _write_device_credentials,
        )

        _ensure_api_credential()
        resolved_base = resolve_api_base_url(base_url)
        # Device-flow (v2) credentials: refresh the 24 h access token at launch
        # so long sessions start on a fresh grant. Skipped when SFERENCE_API_KEY
        # overrides the file — the env token is not the file's grant, and
        # refreshing would swap identities mid-session.
        device_creds = (
            None if os.environ.get("SFERENCE_API_KEY") else _read_device_credentials()
        )
        if device_creds and device_creds.get("refresh_token"):
            try:
                from sference_cli.device_auth import (
                    CLIENT_ID_SFERENCE_CLI,
                    refresh_tokens,
                )

                tokens = refresh_tokens(
                    resolved_base, CLIENT_ID_SFERENCE_CLI, device_creds["refresh_token"]
                )
                _write_device_credentials(tokens)
            except Exception:  # noqa: BLE001 (best-effort; the current token may still be valid)
                # The launch proceeds on the file's token. When that token is
                # already expired, a failed refresh means the session WILL 401 —
                # say so now rather than mid-task.
                if float(device_creds.get("expires_at") or 0) <= time.time():
                    typer.echo(
                        "warning: could not refresh the expired device token; re-run `sference auth login`",
                        err=True,
                    )

        api_key = _launcher_credential()

        # Resolve the picker model set.
        if models:
            model_entries = [{"id": m.strip()} for m in models.split(",") if m.strip()]
        else:
            try:
                model_entries = fetch_sference_model_entries(resolved_base, api_key)
            except (
                OSError,
                ValueError,
                KeyError,
            ) as e:  # URLError/timeouts are OSError
                typer.echo(
                    f"ERROR: could not fetch models from {resolved_base}/v1/models: {e}",
                    err=True,
                )
                typer.echo("Pass --models explicitly to bypass the lookup.", err=True)
                raise typer.Exit(code=1) from None
            if not model_entries:
                typer.echo(
                    "ERROR: /v1/models returned no text-generation models for this account.",
                    err=True,
                )
                raise typer.Exit(code=1)

        launch_claude_code(
            api_key=api_key,
            base_url=resolved_base,
            model=resolve_model(model),
            model_entries=model_entries,
            enable_tool_search=enable_tool_search,
            claude_args=_forwarded_args(ctx),
            dry_run=dry_run,
        )

    @launch_app.command(
        "pi",
        context_settings={"allow_extra_args": True, "ignore_unknown_options": True},
        help="Launch Pi with the Sference extension (live catalog, SSO, decision models).",
    )
    def pi(
        ctx: typer.Context,
        model: str = typer.Option(
            PI_DEFAULT_MODEL,
            "--model",
            "-m",
            help="Pi picker ID, e.g. glm-5.3-flex. Pi ignores SFERENCE_MODEL.",
        ),
        base_url: str | None = typer.Option(
            None,
            "--base-url",
            envvar="SFERENCE_BASE_URL",
            help=f"Sference API base URL (default: {DEFAULT_API_BASE_URL}).",
        ),
        dry_run: bool = typer.Option(
            False,
            "--dry-run",
            help="Print the plan and command without installing anything or launching Pi.",
        ),
    ) -> None:
        """Run ``pi`` with the Sference extension.

        Installs the Sference extension from npm if missing, then execs
        ``pi --provider sference --model <id>
        --models sference/**``. The extension discovers chat and decision
        models from ``GET /v1/models``, signs in with SSO through ``/login
        sference``, and tunes requests. Until pi has a login of its own, an
        ``sk_`` API key configured for this CLI is passed as ``SFERENCE_API_KEY``;
        the CLI's SSO sign-in is not (pi signs in itself). Unknown options and
        trailing args are forwarded to Pi, e.g. ``sference launch pi --
        /path/to/project``.
        """
        launch_pi(
            api_key=_optional_launcher_credential(),
            base_url=resolve_openai_base_url(base_url),
            model=model,
            pi_args=_forwarded_args(ctx),
            dry_run=dry_run,
        )

    @launch_app.command(
        "opencode",
        context_settings={"allow_extra_args": True, "ignore_unknown_options": True},
        help="Launch OpenCode with the Sference plugin (live catalog, SSO, decision models).",
    )
    def opencode(
        ctx: typer.Context,
        model: str = typer.Option(
            OPENCODE_DEFAULT_MODEL,
            "--model",
            "-m",
            help="OpenCode picker ID, e.g. glm-5.3-flex or deepseek-v4.1-flash-1214#high. Ignores SFERENCE_MODEL.",
        ),
        base_url: str | None = typer.Option(
            None,
            "--base-url",
            envvar="SFERENCE_BASE_URL",
            help=f"Sference API base URL (default: {DEFAULT_API_BASE_URL}).",
        ),
        dry_run: bool = typer.Option(
            False,
            "--dry-run",
            help="Print the plan and command without installing anything or launching opencode.",
        ),
    ) -> None:
        """Run ``opencode`` with the Sference plugin.

        Installs ``@sference/opencode`` from npm if missing, sets the default
        model in ``~/.config/opencode/opencode.json``, and execs ``opencode``.
        The plugin discovers chat and decision models from ``GET /v1/models``,
        signs in with SSO through ``opencode auth login sference`` (or
        ``/connect``), and tunes requests. Until opencode has a login of its
        own, an ``sk_`` API key configured for this CLI is passed as
        ``SFERENCE_API_KEY``; the CLI's SSO sign-in is not (opencode signs in
        itself). Unknown options and trailing args are forwarded to opencode.
        """
        launch_opencode(
            api_key=_optional_launcher_credential(),
            base_url=resolve_openai_base_url(base_url),
            model=model,
            opencode_args=_forwarded_args(ctx),
            dry_run=dry_run,
        )

    @launch_app.command(
        "codex",
        context_settings={"allow_extra_args": True, "ignore_unknown_options": True},
        help="Launch OpenAI Codex CLI with Sference Responses-API routing.",
    )
    def codex(
        ctx: typer.Context,
        model: str | None = typer.Option(
            None,
            "--model",
            "-m",
            help=f"Catalog model id (default: SFERENCE_MODEL or {DEFAULT_MODEL}).",
        ),
        base_url: str | None = typer.Option(
            None,
            "--base-url",
            envvar="SFERENCE_BASE_URL",
            help=f"Sference API base URL (default: {DEFAULT_API_BASE_URL}).",
        ),
        dry_run: bool = typer.Option(
            False,
            "--dry-run",
            help="Print provider config and command without launching Codex.",
        ),
    ) -> None:
        """Run ``codex`` with Sference credentials.

        Defines a ``sference`` model provider (``/v1/responses``) through
        ``codex -c`` overrides, so ``~/.codex/config.toml`` is never modified.
        The API key is injected via the ``SFERENCE_API_KEY`` env var. Unknown
        options and trailing args are forwarded to Codex, e.g.
        ``sference launch codex -- exec "fix the bug"`` or
        ``sference launch codex -- -c model_reasoning_effort=high``.
        """
        launch_codex(
            api_key=_launcher_credential(),
            base_url=resolve_openai_base_url(base_url),
            model=resolve_model(model),
            codex_args=_forwarded_args(ctx),
            dry_run=dry_run,
        )

    cursor_app = typer.Typer(
        help="Configure Cursor to chat on Sference (its own-API-key mode).",
        invoke_without_command=True,
    )

    # Shared by the bare `launch cursor` callback and its `on` alias so both
    # document the same flags.
    model_opt = typer.Option(
        None,
        "--model",
        "-m",
        help=f"Default model for new chats (default: SFERENCE_MODEL or {DEFAULT_MODEL}).",
    )
    models_opt = typer.Option(
        None,
        "--models",
        help="Comma-separated catalog ids for the picker (default: live GET /v1/models).",
    )
    base_url_opt = typer.Option(
        None,
        "--base-url",
        envvar="SFERENCE_BASE_URL",
        help=f"Sference API base URL (default: {DEFAULT_API_BASE_URL}).",
    )
    api_key_opt = typer.Option(
        None,
        "--api-key",
        help="Sference API key to store in Cursor (default: your credential, or a newly created one).",
    )
    sference_only_opt = typer.Option(
        False,
        "--sference-only",
        help="Disable all Cursor-provided models, leaving only Sference models in the picker.",
    )
    replace_key_opt = typer.Option(
        False,
        "--replace-existing-key",
        help="Replace an OpenAI key already saved in Cursor (the old key cannot be restored).",
    )
    force_opt = typer.Option(
        False,
        "--force",
        help="Write even while Cursor is running (you must fully restart Cursor afterwards).",
    )
    dry_run_opt = typer.Option(
        False, "--dry-run", help="Print what would change without writing anything."
    )

    @cursor_app.callback()
    def cursor_root(
        ctx: typer.Context,
        model: str | None = model_opt,
        models: str | None = models_opt,
        base_url: str | None = base_url_opt,
        api_key: str | None = api_key_opt,
        sference_only: bool = sference_only_opt,
        replace_existing_key: bool = replace_key_opt,
        force: bool = force_opt,
        dry_run: bool = dry_run_opt,
    ) -> None:
        """Turn Sference routing on for Cursor (default action)."""
        if ctx.invoked_subcommand is not None:
            return
        _cursor_on(
            model=model,
            models=models,
            base_url=base_url,
            api_key=api_key,
            sference_only=sference_only,
            replace_existing_key=replace_existing_key,
            force=force,
            dry_run=dry_run,
        )

    @cursor_app.command(
        "on", help="Turn Sference routing on (same as `sference launch cursor`)."
    )
    def cursor_on_cmd(
        model: str | None = model_opt,
        models: str | None = models_opt,
        base_url: str | None = base_url_opt,
        api_key: str | None = api_key_opt,
        sference_only: bool = sference_only_opt,
        replace_existing_key: bool = replace_key_opt,
        force: bool = force_opt,
        dry_run: bool = dry_run_opt,
    ) -> None:
        _cursor_on(
            model=model,
            models=models,
            base_url=base_url,
            api_key=api_key,
            sference_only=sference_only,
            replace_existing_key=replace_existing_key,
            force=force,
            dry_run=dry_run,
        )

    @cursor_app.command(
        "off", help="Restore Cursor's settings from before `launch cursor`."
    )
    def cursor_off_cmd(
        revoke_key: bool = typer.Option(
            False,
            "--revoke-key",
            help="Also revoke the Sference API key that was created for Cursor.",
        ),
        force: bool = typer.Option(
            False, "--force", help="Restore even while Cursor is running."
        ),
        dry_run: bool = dry_run_opt,
    ) -> None:
        _cursor_off(revoke_key=revoke_key, force=force, dry_run=dry_run)

    @cursor_app.command(
        "status", help="Show whether Cursor chats on Sference right now."
    )
    def cursor_status_cmd() -> None:
        _cursor_status()

    launch_app.add_typer(cursor_app, name="cursor")

    app.add_typer(launch_app, name="launch")
