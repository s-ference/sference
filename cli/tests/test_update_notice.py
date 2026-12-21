import json
import sys

import pytest
import sference_cli.launch as launch_mod
import sference_cli.main as cli_main
import typer
from sference_cli import update_notice as un

NOW = 1_800_000_000.0
DAY = un.CHECK_INTERVAL_S


@pytest.fixture(autouse=True)
def _plain_output(monkeypatch):
    """Colour is tested on its own; everything else asserts on plain text."""
    monkeypatch.setenv("NO_COLOR", "1")


@pytest.fixture
def notice(monkeypatch, tmp_path):
    """A terminal session with an empty cache and PyPI answering 0.11.0."""
    cache = tmp_path / "update_check.json"
    calls: list[str] = []

    def fetch(current: str) -> str:
        calls.append(current)
        return fetch.latest  # type: ignore[attr-defined]

    fetch.latest = "0.11.0"  # type: ignore[attr-defined]
    monkeypatch.setattr(un, "_cache_path", lambda: cache)
    monkeypatch.setattr(un, "_fetch_latest", fetch)
    monkeypatch.setattr(un, "_is_quiet", lambda: False)
    monkeypatch.setattr(un.sys, "prefix", "/home/me/.local/share/uv/tools/sference-cli")
    return type("Notice", (), {"cache": cache, "calls": calls, "fetch": fetch})


def test_prints_one_line_on_stderr_when_newer(notice, capsys) -> None:
    un.maybe_notify("0.10.0", now=NOW)

    out = capsys.readouterr()
    assert out.out == ""
    assert out.err.count("\n") == 1
    assert out.err.startswith("Update available: sference-cli 0.10.0 -> 0.11.0. ")
    assert "Run: uv tool upgrade sference-cli" in out.err
    assert "SFERENCE_NO_UPDATE_CHECK=1" in out.err


@pytest.mark.parametrize("latest", ["0.10.0", "0.9.9", "0.10", "0.11.0rc1", "junk"])
def test_silent_when_not_a_newer_release(notice, capsys, latest) -> None:
    notice.fetch.latest = latest
    un.maybe_notify("0.10.0", now=NOW)
    assert capsys.readouterr().err == ""


def test_compares_numerically_not_as_text(notice, capsys) -> None:
    notice.fetch.latest = "0.10.0"
    un.maybe_notify("0.9.0", now=NOW)
    assert "sference-cli 0.9.0 -> 0.10.0" in capsys.readouterr().err


def test_checks_pypi_at_most_once_a_day(notice, capsys) -> None:
    un.maybe_notify("0.10.0", now=NOW)
    un.maybe_notify("0.10.0", now=NOW + 60)
    un.maybe_notify("0.10.0", now=NOW + DAY - 1)
    assert len(notice.calls) == 1

    un.maybe_notify("0.10.0", now=NOW + DAY)
    assert len(notice.calls) == 2


def test_hint_repeats_daily_not_per_command(notice, capsys) -> None:
    un.maybe_notify("0.10.0", now=NOW)
    assert capsys.readouterr().err != ""

    un.maybe_notify("0.10.0", now=NOW + 60)
    assert capsys.readouterr().err == ""

    un.maybe_notify("0.10.0", now=NOW + DAY)
    assert capsys.readouterr().err != ""


def test_a_newer_release_is_announced_without_waiting_a_day(notice, capsys) -> None:
    un.maybe_notify("0.10.0", now=NOW)
    capsys.readouterr()
    notice.cache.write_text(
        json.dumps(
            {
                "checked_at": NOW,
                "latest": "0.12.0",
                "notified_version": "0.11.0",
                "notified_at": NOW,
            }
        )
    )
    un.maybe_notify("0.10.0", now=NOW + 60)
    assert "-> 0.12.0" in capsys.readouterr().err


def test_stops_after_upgrading(notice, capsys) -> None:
    un.maybe_notify("0.10.0", now=NOW)
    capsys.readouterr()
    un.maybe_notify("0.11.0", now=NOW + DAY + 1)
    assert capsys.readouterr().err == ""


def test_offline_is_silent_and_waits_a_day_before_retrying(
    notice, capsys, monkeypatch
) -> None:
    attempts = []

    def boom(current: str) -> str:
        attempts.append(current)
        raise OSError("no network")

    monkeypatch.setattr(un, "_fetch_latest", boom)
    un.maybe_notify("0.10.0", now=NOW)
    un.maybe_notify("0.10.0", now=NOW + 60)

    assert capsys.readouterr().err == ""
    assert len(attempts) == 1


def test_offline_keeps_the_last_known_release(notice, capsys, monkeypatch) -> None:
    notice.cache.write_text(json.dumps({"checked_at": NOW - DAY, "latest": "0.11.0"}))

    def boom(current: str) -> str:
        raise OSError("no network")

    monkeypatch.setattr(un, "_fetch_latest", boom)
    un.maybe_notify("0.10.0", now=NOW)
    assert "-> 0.11.0" in capsys.readouterr().err


@pytest.mark.parametrize("content", ["not json", "[]", '{"checked_at": "x"}'])
def test_corrupt_cache_is_replaced(notice, capsys, content) -> None:
    notice.cache.write_text(content)
    un.maybe_notify("0.10.0", now=NOW)

    assert "-> 0.11.0" in capsys.readouterr().err
    assert json.loads(notice.cache.read_text())["latest"] == "0.11.0"


def test_unwritable_cache_never_raises(notice, capsys, monkeypatch) -> None:
    def deny(data: dict) -> None:
        raise PermissionError("read-only home")

    monkeypatch.setattr(un, "_save", deny)
    un.maybe_notify("0.10.0", now=NOW)
    un.maybe_notify("0.10.0", now=NOW + 60)

    assert capsys.readouterr().err == ""
    assert notice.calls == [], "no request when the answer cannot be remembered"


def test_source_checkout_without_metadata_is_skipped(notice, capsys) -> None:
    un.maybe_notify("0.0.0-dev", now=NOW)
    assert capsys.readouterr().err == ""
    assert notice.calls == []


class _Stream:
    def __init__(self, tty: bool) -> None:
        self._tty = tty

    def isatty(self) -> bool:
        return self._tty


def _terminal(monkeypatch, *, stdout: bool = True, stderr: bool = True) -> None:
    monkeypatch.delenv("CI", raising=False)
    monkeypatch.delenv(un.OPT_OUT_ENV, raising=False)
    monkeypatch.setattr(un.sys, "stdout", _Stream(stdout))
    monkeypatch.setattr(un.sys, "stderr", _Stream(stderr))


def test_a_plain_terminal_is_not_quiet(monkeypatch) -> None:
    _terminal(monkeypatch)
    assert un._is_quiet() is False


@pytest.mark.parametrize("stream", ["stdout", "stderr"])
def test_quiet_when_a_stream_is_piped(monkeypatch, stream) -> None:
    _terminal(monkeypatch, **{stream: False})
    assert un._is_quiet() is True


@pytest.mark.parametrize("name", ["CI", un.OPT_OUT_ENV])
@pytest.mark.parametrize(
    ("value", "quiet"),
    [("1", True), ("true", True), ("0", False), ("false", False), ("", False)],
)
def test_env_switches(monkeypatch, name, value, quiet) -> None:
    _terminal(monkeypatch)
    monkeypatch.setenv(name, value)
    assert un._is_quiet() is quiet


def test_quiet_means_no_request_and_no_cache_file(
    monkeypatch, tmp_path, capsys
) -> None:
    cache = tmp_path / "update_check.json"
    monkeypatch.setattr(un, "_cache_path", lambda: cache)
    monkeypatch.setattr(
        un, "_fetch_latest", lambda current: pytest.fail("checked PyPI while quiet")
    )
    monkeypatch.setenv(un.OPT_OUT_ENV, "1")

    un.maybe_notify("0.10.0", now=NOW)

    assert capsys.readouterr().err == ""
    assert not cache.exists()


@pytest.mark.parametrize(
    ("prefix", "command"),
    [
        ("/home/me/.local/share/uv/tools/sference-cli", "uv tool upgrade sference-cli"),
        (
            r"C:\Users\me\AppData\Roaming\uv\tools\sference-cli",
            "uv tool upgrade sference-cli",
        ),
        ("/home/me/.local/pipx/venvs/sference-cli", "pipx upgrade sference-cli"),
        ("/home/me/project/.venv", "pip install --upgrade sference-cli"),
    ],
)
def test_upgrade_command_follows_the_installer(prefix, command) -> None:
    assert un.upgrade_command(prefix) == command


def test_main_notifies_after_the_command(monkeypatch) -> None:
    order: list[str] = []
    monkeypatch.setattr(cli_main, "app", lambda: order.append("command"))
    monkeypatch.setattr(
        cli_main.update_notice, "maybe_notify", lambda v: order.append(f"notice {v}")
    )
    cli_main.main()
    assert order == ["command", f"notice {cli_main._CLI_VERSION}"]


def test_main_notifies_when_the_command_exits_nonzero(monkeypatch) -> None:
    said: list[str] = []

    def failing() -> None:
        sys.exit(2)

    monkeypatch.setattr(cli_main, "app", failing)
    monkeypatch.setattr(cli_main.update_notice, "maybe_notify", said.append)
    with pytest.raises(SystemExit) as exc:
        cli_main.main()
    assert exc.value.code == 2
    assert said == [cli_main._CLI_VERSION]


def test_main_stays_out_of_the_way_on_ctrl_c(monkeypatch) -> None:
    said: list[str] = []

    def interrupted() -> None:
        raise KeyboardInterrupt

    monkeypatch.setattr(cli_main, "app", interrupted)
    monkeypatch.setattr(cli_main.update_notice, "maybe_notify", said.append)
    with pytest.raises(KeyboardInterrupt):
        cli_main.main()
    assert said == []


def test_launchers_notify_before_handing_over(monkeypatch, capsys) -> None:
    """exec replaces the process, so main() never gets to say it afterwards.

    The line is printed and also passed on in the environment, because pi
    redraws the terminal on start; its extension shows it inside pi.
    """
    handed: list[dict[str, str]] = []
    monkeypatch.setattr(launch_mod.sys, "platform", "linux")
    monkeypatch.setattr(
        launch_mod.update_notice, "pending_notice", lambda v: f"upgrade from {v}"
    )
    monkeypatch.setattr(
        launch_mod.os, "execvpe", lambda binary, cmd, env: handed.append(env)
    )
    caller_env = {"PATH": "/bin"}

    launch_mod._exec("/usr/local/bin/pi", ["pi"], caller_env)

    message = f"upgrade from {launch_mod.__version__}"
    assert capsys.readouterr().err == message + "\n"
    assert handed == [{"PATH": "/bin", un.NOTICE_ENV: message}]
    assert caller_env == {"PATH": "/bin"}


def test_launchers_pass_nothing_when_no_notice_is_due(monkeypatch, capsys) -> None:
    handed: list[dict[str, str]] = []
    monkeypatch.setattr(launch_mod.sys, "platform", "linux")
    monkeypatch.setattr(launch_mod.update_notice, "pending_notice", lambda v: None)
    monkeypatch.setattr(
        launch_mod.os, "execvpe", lambda binary, cmd, env: handed.append(env)
    )

    launch_mod._exec("/usr/local/bin/pi", ["pi"], {"PATH": "/bin"})

    assert capsys.readouterr().err == ""
    assert handed == [{"PATH": "/bin"}]


def test_windows_launchers_leave_the_notice_to_main(monkeypatch) -> None:
    """No exec on Windows: the tool runs as a child and main() notifies after it."""
    said: list[str] = []
    monkeypatch.setattr(launch_mod.sys, "platform", "win32")
    monkeypatch.setattr(launch_mod.update_notice, "pending_notice", said.append)
    monkeypatch.setattr(launch_mod.subprocess, "call", lambda cmd, env: 0)
    with pytest.raises(SystemExit):
        launch_mod._exec("pi.exe", ["pi.exe"], {})
    assert said == []


def test_title_is_bold_yellow_in_a_colour_terminal(monkeypatch, capsys) -> None:
    monkeypatch.delenv("NO_COLOR")
    monkeypatch.setenv("TERM", "xterm-256color")
    monkeypatch.setattr(un.sys, "platform", "linux")

    un.emit("Update available: sference-cli 0.10.0 -> 0.11.0. Run: x")

    assert capsys.readouterr().err == (
        "\x1b[1;33mUpdate available:\x1b[0m sference-cli 0.10.0 -> 0.11.0. Run: x\n"
    )


@pytest.mark.parametrize(
    ("env", "platform"),
    [
        ({"NO_COLOR": "1"}, "linux"),
        ({"TERM": "dumb"}, "linux"),
        ({}, "win32"),
    ],
)
def test_no_colour_where_it_is_unwanted_or_unsupported(
    monkeypatch, capsys, env, platform
) -> None:
    for name in ("NO_COLOR", "TERM", "WT_SESSION", "ANSICON"):
        monkeypatch.delenv(name, raising=False)
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setattr(un.sys, "platform", platform)

    un.emit("Update available: sference-cli 0.10.0 -> 0.11.0.")

    assert (
        capsys.readouterr().err == "Update available: sference-cli 0.10.0 -> 0.11.0.\n"
    )


def test_the_notice_passed_to_tools_carries_no_colour_codes(
    monkeypatch, capsys
) -> None:
    handed: list[dict[str, str]] = []
    monkeypatch.delenv("NO_COLOR")
    monkeypatch.setenv("TERM", "xterm-256color")
    monkeypatch.setattr(launch_mod.sys, "platform", "linux")
    monkeypatch.setattr(
        launch_mod.update_notice,
        "pending_notice",
        lambda v: "Update available: sference-cli 0.10.0 -> 0.11.0.",
    )
    monkeypatch.setattr(
        launch_mod.os, "execvpe", lambda binary, cmd, env: handed.append(env)
    )

    launch_mod._exec("/usr/local/bin/pi", ["pi"], {})

    assert "\x1b[" in capsys.readouterr().err
    assert "\x1b" not in handed[0][un.NOTICE_ENV]


def test_real_ctrl_c_in_a_command_is_not_followed_by_a_notice(monkeypatch) -> None:
    """Click turns KeyboardInterrupt into SystemExit(130) inside app()."""
    said: list[str] = []
    interrupted = typer.Typer()

    @interrupted.command()
    def run() -> None:
        raise KeyboardInterrupt

    monkeypatch.setattr(cli_main, "app", lambda: interrupted(args=[]))
    monkeypatch.setattr(cli_main.update_notice, "maybe_notify", said.append)
    with pytest.raises(SystemExit) as exc:
        cli_main.main()
    assert exc.value.code == 130
    assert said == []


def test_launchers_drop_an_inherited_notice(monkeypatch, capsys) -> None:
    """A launcher run from inside a launched tool must not pass the old notice on."""
    handed: list[dict[str, str]] = []
    monkeypatch.setattr(launch_mod.sys, "platform", "linux")
    monkeypatch.setattr(launch_mod.update_notice, "pending_notice", lambda v: None)
    monkeypatch.setattr(
        launch_mod.os, "execvpe", lambda binary, cmd, env: handed.append(env)
    )
    caller_env = {"PATH": "/bin", un.NOTICE_ENV: "stale notice from the outer tool"}

    launch_mod._exec("/usr/local/bin/pi", ["pi"], caller_env)

    assert handed == [{"PATH": "/bin"}]
    assert un.NOTICE_ENV in caller_env, "the caller's dict is not modified"


def test_windows_launchers_drop_an_inherited_notice_too(monkeypatch) -> None:
    handed: list[dict[str, str]] = []

    def call(cmd: list[str], env: dict[str, str]) -> int:
        handed.append(env)
        return 0

    monkeypatch.setattr(launch_mod.sys, "platform", "win32")
    monkeypatch.setattr(launch_mod.subprocess, "call", call)
    with pytest.raises(SystemExit):
        launch_mod._exec(
            "pi.exe", ["pi.exe"], {"PATH": "C:\\bin", un.NOTICE_ENV: "stale notice"}
        )
    assert handed == [{"PATH": "C:\\bin"}]
