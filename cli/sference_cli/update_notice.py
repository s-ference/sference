"""Quiet "a newer sference-cli is available" hint.

At most once a day the CLI asks PyPI for the latest release and remembers the
answer in ``~/.sference/update_check.json``. When that release is newer than
the installed one, one line goes to stderr after the command finishes, also at
most once a day per release. Its title is bold yellow unless ``NO_COLOR`` is set.

The launchers (``sference launch pi`` and friends) replace this process with
the tool, so for them the line is printed just before the hand-off instead.
pi redraws the terminal on start and would wipe it, so the launcher also passes
the line in ``SFERENCE_CLI_UPDATE_NOTICE`` and the pi extension shows it in pi.

It only ever prints a hint. The CLI cannot know for certain whether uv, pipx
or pip installed it, so it never upgrades itself.

Nothing is checked or printed when ``SFERENCE_NO_UPDATE_CHECK`` is set, when
``CI`` is set, or when stdout or stderr is not a terminal (pipes, redirects,
scripts). Every failure is swallowed: this must never break or slow a command
beyond :data:`FETCH_TIMEOUT_S` once a day.

Stdlib-only, like ``device_auth``.
"""

from __future__ import annotations

import json
import os
import re
import sys
import time
import urllib.request
from pathlib import Path

PACKAGE = "sference-cli"
PYPI_URL = f"https://pypi.org/pypi/{PACKAGE}/json"
CHECK_INTERVAL_S = 24 * 60 * 60
FETCH_TIMEOUT_S = 1.5
OPT_OUT_ENV = "SFERENCE_NO_UPDATE_CHECK"
# Launchers hand the hint to the tool they start; the pi extension shows it.
NOTICE_ENV = "SFERENCE_CLI_UPDATE_NOTICE"
# Every notice starts with this; it is the part that gets colour.
TITLE = "Update available:"

_FALSY = {"", "0", "false", "no", "off"}
_RELEASE_RE = re.compile(r"\d+(?:\.\d+)*")


def _cache_path() -> Path:
    return Path.home() / ".sference" / "update_check.json"


def _env_on(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() not in _FALSY


def _is_quiet() -> bool:
    """True when no check and no hint should happen at all."""
    if _env_on(OPT_OUT_ENV) or _env_on("CI"):
        return True
    try:
        return not (sys.stdout.isatty() and sys.stderr.isatty())
    except (AttributeError, ValueError):
        return True


def _release(version: str, *, exact: bool) -> tuple[int, ...] | None:
    """``"0.10.0"`` -> ``(0, 10, 0)``.

    ``exact`` rejects anything but a plain release, so a pre-release on PyPI is
    never offered. Without it the leading release of ``0.11.0rc1`` is used,
    which is right for the installed version.
    """
    text = version.strip()
    match = _RELEASE_RE.fullmatch(text) if exact else _RELEASE_RE.match(text)
    if not match:
        return None
    parts = [int(p) for p in match.group(0).split(".")]
    while len(parts) > 1 and parts[-1] == 0:
        parts.pop()
    return tuple(parts)


def _load() -> dict:
    try:
        data = json.loads(_cache_path().read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _save(data: dict) -> None:
    path = _cache_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, sort_keys=True), encoding="utf-8")


def _fetch_latest(current: str) -> str | None:
    """Latest release on PyPI, or None when it cannot be read in time."""
    req = urllib.request.Request(
        PYPI_URL,
        headers={"Accept": "application/json", "User-Agent": f"{PACKAGE}/{current}"},
    )
    with urllib.request.urlopen(req, timeout=FETCH_TIMEOUT_S) as resp:
        latest = json.loads(resp.read().decode("utf-8"))["info"]["version"]
    return latest if isinstance(latest, str) else None


def _age(state: dict, key: str, now: float) -> float:
    """Seconds since ``state[key]``; infinite when absent, bad or in the future."""
    stamp = state.get(key)
    if not isinstance(stamp, (int, float)) or isinstance(stamp, bool) or stamp > now:
        return float("inf")
    return now - stamp


def upgrade_command(prefix: str | None = None) -> str:
    """Best guess at the command that upgrades this install."""
    where = (prefix if prefix is not None else sys.prefix).replace("\\", "/").lower()
    if "/uv/tools/" in where:
        return f"uv tool upgrade {PACKAGE}"
    if "/pipx/" in where:
        return f"pipx upgrade {PACKAGE}"
    return f"pip install --upgrade {PACKAGE}"


def _check(current: str, now: float) -> str | None:
    installed = _release(current, exact=False)
    if installed is None or installed == (0,):
        return None  # source checkout without package metadata

    state = _load()
    dirty = False

    if _age(state, "checked_at", now) >= CHECK_INTERVAL_S:
        # Stamp the attempt even when it fails, so an offline machine waits a
        # day before trying again instead of paying the timeout on every command.
        state["checked_at"] = now
        # Saved before the request: if the cache cannot be written (read-only
        # home), _save raises and the command is not slowed by a request whose
        # answer could never be remembered.
        _save(state)
        dirty = True
        try:
            fetched = _fetch_latest(current)
        except Exception:  # noqa: BLE001 - network, TLS, JSON, anything
            fetched = None
        if fetched:
            state["latest"] = fetched

    message = None
    latest = state.get("latest")
    available = _release(latest, exact=True) if isinstance(latest, str) else None
    if available is not None and available > installed:
        already_said = (
            state.get("notified_version") == latest
            and _age(state, "notified_at", now) < CHECK_INTERVAL_S
        )
        if not already_said:
            state["notified_version"] = latest
            state["notified_at"] = now
            dirty = True
            message = (
                f"{TITLE} sference-cli {current} -> {latest}. "
                f"Run: {upgrade_command()}  "
                f"[{OPT_OUT_ENV}=1 hides this]"
            )

    if dirty:
        _save(state)
    return message


def pending_notice(current: str, *, now: float | None = None) -> str | None:
    """The hint when one is due, and mark it as said. Never raises."""
    try:
        if _is_quiet():
            return None
        return _check(current, time.time() if now is None else now)
    except Exception:  # noqa: BLE001 - a hint must never break the command
        return None


def _use_colour() -> bool:
    if os.environ.get("NO_COLOR") or os.environ.get("TERM") == "dumb":
        return False
    if sys.platform == "win32":
        # Only terminals known to understand ANSI; classic conhost may not.
        return bool(os.environ.get("WT_SESSION") or os.environ.get("ANSICON"))
    return True


def emit(message: str) -> None:
    """Write a notice on stderr, its title in bold yellow so it is not missed."""
    try:
        if message.startswith(TITLE) and _use_colour():
            message = f"\x1b[1;33m{TITLE}\x1b[0m{message[len(TITLE) :]}"
        print(message, file=sys.stderr)
    except Exception:  # noqa: BLE001 - a hint must never break the command
        return


def maybe_notify(current: str, *, now: float | None = None) -> None:
    """Print the hint on stderr when one is due. Never raises."""
    message = pending_notice(current, now=now)
    if message:
        emit(message)
