import json
import subprocess
import urllib.error
from pathlib import Path
from unittest.mock import MagicMock

import httpx
import pytest
import sference_cli.launch as launch_mod
import sference_cli.main as cli_main
from sference_cli.stream_cache import (
    cache_key_from_file,
    get_cached_batch_id,
    set_cached_batch,
)
from sference_sdk import ApiError
from sference_sdk.models import StreamEventList
from typer.testing import CliRunner

runner = CliRunner()
FIXTURES = Path(__file__).resolve().parent / "fixtures"


def test_cli_version_flag() -> None:
    from importlib.metadata import version

    r = runner.invoke(cli_main.app, ["--version"])
    assert r.exit_code == 0
    assert "sference-cli" in r.stdout
    assert version("sference-cli") in r.stdout
    assert "sference-sdk" in r.stdout
    assert version("sference-sdk") in r.stdout


def _with_fake_credential(monkeypatch) -> None:
    """auth me / batch commands require a stored credential before calling the API."""
    monkeypatch.setattr(cli_main, "_read_token", lambda: "sk_fake_for_tests")


def _serve(monkeypatch, handler) -> list[httpx.Request]:
    """Run the CLI on the real SDK client with ``handler`` as the API, so error
    statuses, timeouts and re-credentialing go through the SDK's own code."""
    sent: list[httpx.Request] = []

    def record(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return handler(request)

    real = cli_main.SferenceClient
    monkeypatch.setattr(
        cli_main,
        "SferenceClient",
        lambda **kw: real(transport=httpx.MockTransport(record), **kw),
    )
    return sent


def _batch(batch_id: str, status: str) -> dict:
    d = json.loads(
        (FIXTURES / "V1BatchesBatchIdGetBatch" / "200.json").read_text(encoding="utf-8")
    )
    return {**d, "id": batch_id, "status": status}


def _batch_input(monkeypatch, tmp_path: Path) -> Path:
    """A one-line batch file, with the resume cache isolated to ``tmp_path``."""
    monkeypatch.setenv("SFERENCE_STREAM_CACHE", str(tmp_path / "stream_cache.json"))
    path = tmp_path / "in.jsonl"
    path.write_text(
        '{"custom_id":"r1","method":"POST","url":"/v1/chat/completions","body":{"model":"m","messages":[{"role":"user","content":"hi"}]}}\n',
        encoding="utf-8",
    )
    return path


_FAKE_ENTRIES = [
    {
        "id": "zai-org/GLM-5.2",
        "display_name": "GLM 5.2",
        "modality": "text_generation",
        "context_tokens": 1048576,
    },
    {
        "id": "deepseek-ai/DeepSeek-V4.1-Flash-1017",
        "display_name": "DeepSeek V4.1 Flash (1017)",
        "modality": "text_generation",
        "context_tokens": 1048576,
    },
]


def _mock_launch_net(monkeypatch, tmp_path: Path) -> dict:
    """Keep launch claude hermetic: no live catalog fetch, no device-flow
    refresh, and the picker cache prime lands in a temp dir."""
    monkeypatch.setattr(cli_main, "_read_device_credentials", lambda: None)
    monkeypatch.setattr(
        "sference_cli.launch.fetch_sference_model_entries",
        lambda base, key: list(_FAKE_ENTRIES),
    )
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path))
    calls: dict = {"primed": None}

    def fake_prime(entries, base_url):
        calls["primed"] = (entries, base_url)
        from sference_cli._discovery import prime_picker_cache as real_prime

        return real_prime(entries, base_url)

    monkeypatch.setattr("sference_cli.launch.prime_picker_cache", fake_prime)
    return calls


class FakeResult:
    def __init__(self, payload: dict):
        self._payload = payload
        self.access_token = payload.get("access_token")

    def model_dump(self) -> dict:
        return self._payload


class FakeClient:
    def __init__(self, *args, **kwargs):
        pass

    def get_response(self, response_id: str):
        _ = response_id
        # Default fake: always in progress.
        return self.create_response(model="m", input=[{"role": "user", "content": "x"}])

    def get_me(self):
        return json.loads(
            (FIXTURES / "V1AuthMeMe" / "200.json").read_text(encoding="utf-8")
        )

    def submit_batch(self, **kwargs):
        return FakeResult(
            json.loads(
                (FIXTURES / "V1BatchesCreateBatch" / "201.json").read_text(
                    encoding="utf-8"
                )
            )
        )

    def list_batches(self):
        return FakeResult(
            json.loads(
                (FIXTURES / "V1BatchesListBatches" / "200.json").read_text(
                    encoding="utf-8"
                )
            )
        )

    def get_batch(self, batch_id: str):
        d = json.loads(
            (FIXTURES / "V1BatchesBatchIdGetBatch" / "200.json").read_text(
                encoding="utf-8"
            )
        )
        d["id"] = batch_id
        return FakeResult(d)

    def wait_for_completion(self, batch_id: str, poll_interval: float, timeout: float):
        return self.get_batch(batch_id)

    def get_results(self, batch_id: str):
        d = json.loads(
            (FIXTURES / "V1BatchesBatchIdResultsGetResults" / "200.json").read_text(
                encoding="utf-8"
            )
        )
        d["batch_id"] = batch_id
        return FakeResult(d)

    def cancel_batch(self, batch_id: str):
        d = json.loads(
            (FIXTURES / "V1BatchesBatchIdCancelCancelBatch" / "200.json").read_text(
                encoding="utf-8"
            )
        )
        d["id"] = batch_id
        return FakeResult(d)

    def download_results_jsonl(self, batch_id: str, out):
        out.write(b'{"batch_id": "' + batch_id.encode("utf-8") + b'"}\n')

    def create_stream(self, name: str, window: str = "24h"):
        return FakeResult(
            json.loads(
                (FIXTURES / "V1StreamsCreateStream" / "201.json").read_text(
                    encoding="utf-8"
                )
            )
        )

    def list_streams(self):
        return FakeResult(
            json.loads(
                (FIXTURES / "V1StreamsListStreams" / "200.json").read_text(
                    encoding="utf-8"
                )
            )
        )

    def get_stream(self, stream_id: str):
        d = json.loads(
            (FIXTURES / "V1StreamsStreamIdGetStream" / "200.json").read_text(
                encoding="utf-8"
            )
        )
        d["id"] = stream_id
        return FakeResult(d)

    def create_response(
        self, *, model: str, input: list, metadata: dict | None = None, **kwargs
    ):
        """Mock create_response (keyword-only, matches SDK signature)."""
        _ = kwargs
        return FakeResult(
            {
                "id": "resp_019d58a7e8b472c8a8f10346c9b7f3c5",
                "object": "response",
                "created_at": 1712345678,
                "model": model,
                "status": "in_progress",
                "metadata": metadata or {},
                "input": input,
                "output": [
                    {
                        "type": "message",
                        "id": "msg_0",
                        "role": "assistant",
                        "status": "completed",
                        "content": [
                            {
                                "type": "output_text",
                                "text": "Mock response",
                                "annotations": [],
                            }
                        ],
                    }
                ],
                "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15},
            }
        )

    def archive_stream(self, stream_id: str):
        d = json.loads(
            (FIXTURES / "V1StreamsStreamIdPatchStream" / "200.json").read_text(
                encoding="utf-8"
            )
        )
        d["id"] = stream_id
        return FakeResult(d)

    def cancel_stream(self, stream_id: str):
        d = json.loads(
            (FIXTURES / "V1StreamsStreamIdPatchStream" / "200.json").read_text(
                encoding="utf-8"
            )
        )
        d["id"] = stream_id
        d["status"] = "cancelled"
        d["cancelled_at"] = "2026-04-04T10:18:00+00:00"
        d["archived_at"] = None
        return FakeResult(d)

    def list_responses_events(self, *, stream_id: str | None = None, **kwargs):
        _ = stream_id
        _ = kwargs
        raw = json.loads(
            (FIXTURES / "V1ResponsesEventsListResponseEvents" / "200.json").read_text(
                encoding="utf-8"
            )
        )
        return StreamEventList.model_validate(raw)

    def list_models(self):
        return json.loads(
            (FIXTURES / "V1ModelsListModels" / "200.json").read_text(encoding="utf-8")
        )

    def create_decision(self, **kwargs):
        self.decision_kwargs = kwargs
        from sference_sdk.models import DecisionResponse

        raw = json.loads(
            (FIXTURES / "createDecision" / "200.json").read_text(encoding="utf-8")
        )
        return DecisionResponse.model_validate(raw)

    def create_embeddings(self, **kwargs):
        _ = kwargs
        return FakeResult(
            {
                "object": "list",
                "data": [{"object": "embedding", "index": 0, "embedding": [0.1]}],
                "model": kwargs.get("model", "m"),
                "usage": {"prompt_tokens": 1, "total_tokens": 1},
            }
        )


class FakeTrackingClient(FakeClient):
    def __init__(self) -> None:
        self.submit_calls = 0

    def submit_batch(self, **kwargs):
        self.submit_calls += 1
        return super().submit_batch(**kwargs)


class FakeFailedStreamClient(FakeClient):
    def get_batch(self, batch_id: str):
        d = json.loads(
            (FIXTURES / "V1BatchesBatchIdGetBatch" / "200.json").read_text(
                encoding="utf-8"
            )
        )
        d["id"] = batch_id
        d["status"] = "failed"
        return FakeResult(d)


@pytest.mark.parametrize("validate", [True, False])
def test_auth_login_api_key_noninteractive(monkeypatch, tmp_path: Path, validate: bool):
    monkeypatch.setattr(cli_main, "CREDENTIALS_PATH", tmp_path / "credentials.json")
    sent = _serve(
        monkeypatch, lambda _r: httpx.Response(200, json=FakeClient().get_me())
    )
    result = runner.invoke(
        cli_main.app,
        [
            "auth",
            "login",
            "--api-key",
            "sk_test_cli_key_abc",
            *([] if validate else ["--no-validate"]),
        ],
    )
    assert result.exit_code == 0, result.output
    assert "Credentials saved" in result.stdout
    data = json.loads((tmp_path / "credentials.json").read_text(encoding="utf-8"))
    assert data["token"] == "sk_test_cli_key_abc"
    if validate:
        assert [r.headers["authorization"] for r in sent] == [
            "Bearer sk_test_cli_key_abc"
        ]
        assert "Authenticated as admin (admin)." in result.stdout
    else:
        assert sent == []


def _fake_device_start() -> dict:
    return json.loads(
        (FIXTURES / "V1OauthDeviceCodeDeviceCode" / "200.json").read_text(
            encoding="utf-8"
        )
    )


def _fake_device_tokens() -> dict:
    return json.loads(
        (FIXTURES / "V1OauthTokenToken" / "200.json").read_text(encoding="utf-8")
    )


def test_auth_login_device_flow_opens_browser(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(cli_main, "CREDENTIALS_PATH", tmp_path / "credentials.json")
    opened: list[str] = []

    def fake_open(url: str, new: int = 0, autoraise: bool = True) -> bool:
        opened.append(url)
        return True

    monkeypatch.setattr(cli_main.webbrowser, "open", fake_open)
    monkeypatch.setattr(
        cli_main, "start_device_login", lambda *a, **k: _fake_device_start()
    )
    monkeypatch.setattr(
        cli_main, "poll_for_tokens", lambda *a, **k: _fake_device_tokens()
    )
    result = runner.invoke(cli_main.app, ["auth", "login", "--no-validate"])
    assert result.exit_code == 0
    assert opened == [
        f"https://app.sference.com/device?code={_fake_device_start()['user_code']}"
    ]
    data = json.loads((tmp_path / "credentials.json").read_text(encoding="utf-8"))
    assert data["access_token"] == _fake_device_tokens()["access_token"]
    assert data["refresh_token"] == _fake_device_tokens()["refresh_token"]
    assert data["expires_at"] > 0


def test_auth_login_device_flow_no_browser(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(cli_main, "CREDENTIALS_PATH", tmp_path / "credentials.json")
    mock_open = MagicMock()
    monkeypatch.setattr(cli_main.webbrowser, "open", mock_open)
    monkeypatch.setattr(
        cli_main, "start_device_login", lambda *a, **k: _fake_device_start()
    )
    monkeypatch.setattr(
        cli_main, "poll_for_tokens", lambda *a, **k: _fake_device_tokens()
    )
    result = runner.invoke(
        cli_main.app, ["auth", "login", "--no-browser", "--no-validate"]
    )
    assert result.exit_code == 0
    mock_open.assert_not_called()
    assert _fake_device_start()["user_code"] in result.stdout
    data = json.loads((tmp_path / "credentials.json").read_text(encoding="utf-8"))
    assert data["access_token"] == _fake_device_tokens()["access_token"]


def test_auth_login_device_flow_start_failure_exits_1(monkeypatch, tmp_path: Path):
    from sference_cli.device_auth import DeviceAuthError

    monkeypatch.setattr(cli_main, "CREDENTIALS_PATH", tmp_path / "credentials.json")
    monkeypatch.setattr(cli_main.webbrowser, "open", MagicMock())

    def boom(*a, **k):
        raise DeviceAuthError("invalid_client", "unknown client_id")

    monkeypatch.setattr(cli_main, "start_device_login", boom)
    result = runner.invoke(cli_main.app, ["auth", "login", "--no-validate"])
    assert result.exit_code == 1
    assert "unknown client_id" in result.output
    assert not (tmp_path / "credentials.json").exists()


def test_read_token_legacy_api_key_shape(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(cli_main, "CREDENTIALS_PATH", tmp_path / "credentials.json")
    monkeypatch.delenv("SFERENCE_API_KEY", raising=False)
    (tmp_path / "credentials.json").write_text(
        json.dumps({"token": "sk_legacy"}), encoding="utf-8"
    )
    assert cli_main._read_token() == "sk_legacy"


def test_read_token_valid_device_credentials_skip_refresh(monkeypatch, tmp_path: Path):
    import time as _time

    monkeypatch.setattr(cli_main, "CREDENTIALS_PATH", tmp_path / "credentials.json")
    monkeypatch.delenv("SFERENCE_API_KEY", raising=False)
    (tmp_path / "credentials.json").write_text(
        json.dumps(
            {
                "access_token": "jwt_valid",
                "refresh_token": "rt_valid",
                "expires_at": _time.time() + 3600,
            }
        ),
        encoding="utf-8",
    )
    refresh_mock = MagicMock()
    monkeypatch.setattr(cli_main, "refresh_tokens", refresh_mock)
    assert cli_main._read_token() == "jwt_valid"
    refresh_mock.assert_not_called()


def test_read_token_expired_device_credentials_refresh(monkeypatch, tmp_path: Path):
    import time as _time

    monkeypatch.setattr(cli_main, "CREDENTIALS_PATH", tmp_path / "credentials.json")
    monkeypatch.delenv("SFERENCE_API_KEY", raising=False)
    (tmp_path / "credentials.json").write_text(
        json.dumps(
            {
                "access_token": "jwt_stale",
                "refresh_token": "rt_old",
                "expires_at": _time.time() - 10,
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(
        cli_main,
        "refresh_tokens",
        lambda base, client, rt: {
            "access_token": "jwt_fresh",
            "token_type": "bearer",
            "expires_in": 86400,
            "refresh_token": "rt_new",
        },
    )
    assert cli_main._read_token() == "jwt_fresh"
    data = json.loads((tmp_path / "credentials.json").read_text(encoding="utf-8"))
    assert data["access_token"] == "jwt_fresh"
    assert data["refresh_token"] == "rt_new"


def _write_device_creds(path: Path, **overrides) -> None:
    import time as _time

    payload = {
        "access_token": "jwt_device",
        "refresh_token": "rt_device",
        "expires_at": _time.time() + 3600,
    }
    payload.update(overrides)
    path.write_text(json.dumps(payload), encoding="utf-8")


def test_device_login_beats_api_key_env_var(monkeypatch, tmp_path: Path, capsys):
    """A signed-in device wins over SFERENCE_API_KEY: an sk_ key left in a shell
    used to swallow a login the user had just completed."""
    monkeypatch.setattr(cli_main, "CREDENTIALS_PATH", tmp_path / "credentials.json")
    monkeypatch.setattr(cli_main, "_warned", set())
    monkeypatch.setenv("SFERENCE_API_KEY", "sk_from_the_environment")
    _write_device_creds(tmp_path / "credentials.json")

    assert cli_main._read_token() == "jwt_device"
    err = capsys.readouterr().err
    assert "SFERENCE_API_KEY is set" in err
    # Credential resolution runs repeatedly per command; the notice is not a spam source.
    cli_main._read_token()
    assert "SFERENCE_API_KEY is set" not in capsys.readouterr().err


def test_api_key_env_var_still_used_without_a_device_login(monkeypatch, tmp_path: Path):
    """Product integrations (litellm, CI) never run the device flow — the key
    remains the credential when there is no grant to prefer."""
    monkeypatch.setattr(cli_main, "CREDENTIALS_PATH", tmp_path / "credentials.json")
    monkeypatch.setenv("SFERENCE_API_KEY", "sk_from_the_environment")
    assert cli_main._read_token() == "sk_from_the_environment"


def test_api_key_env_var_is_the_fallback_when_the_grant_is_dead(
    monkeypatch, tmp_path: Path
):
    """A revoked grant must not strand a caller who also has a usable key."""
    import time as _time

    from sference_cli.device_auth import DeviceAuthError

    monkeypatch.setattr(cli_main, "CREDENTIALS_PATH", tmp_path / "credentials.json")
    monkeypatch.setenv("SFERENCE_API_KEY", "sk_from_the_environment")
    _write_device_creds(tmp_path / "credentials.json", expires_at=_time.time() - 10)

    def revoked(*_a, **_k):
        raise DeviceAuthError("invalid_grant", "This grant was revoked — sign in again")

    monkeypatch.setattr(cli_main, "refresh_tokens", revoked)
    assert cli_main._read_token() == "sk_from_the_environment"


def test_login_validates_the_credential_it_just_minted(monkeypatch, tmp_path: Path):
    """The validation step must use the fresh token, not re-resolve one — an
    env key made a successful login report a bare 401."""
    monkeypatch.setattr(cli_main, "CREDENTIALS_PATH", tmp_path / "credentials.json")
    monkeypatch.setenv("SFERENCE_API_KEY", "sk_from_the_environment")
    monkeypatch.setattr(cli_main.webbrowser, "open", MagicMock())
    monkeypatch.setattr(
        cli_main, "start_device_login", lambda *a, **k: _fake_device_start()
    )
    monkeypatch.setattr(
        cli_main, "poll_for_tokens", lambda *a, **k: _fake_device_tokens()
    )

    seen: dict = {}

    def fake_client(base_url=None, *, timeout=None, token=None):
        seen["token"] = token
        client = MagicMock()
        client.get_me.return_value = {"username": "dev@example.com", "role": "admin"}
        return client

    monkeypatch.setattr(cli_main, "_client", fake_client)
    result = runner.invoke(cli_main.app, ["auth", "login", "--no-browser"])
    assert result.exit_code == 0, result.stdout
    assert seen["token"] == _fake_device_tokens()["access_token"]


def test_stale_device_token_is_refreshed_and_the_call_retried(
    monkeypatch, tmp_path: Path
):
    """A grant rotated server-side leaves the cached token looking valid
    locally; the first 401 must refresh, persist the new pair and retry."""
    monkeypatch.setattr(cli_main, "CREDENTIALS_PATH", tmp_path / "credentials.json")
    monkeypatch.setattr(cli_main, "_device_grant_dead", False)
    monkeypatch.delenv("SFERENCE_API_KEY", raising=False)
    _write_device_creds(tmp_path / "credentials.json")
    monkeypatch.setattr(
        cli_main,
        "refresh_tokens",
        lambda *_a: {
            "access_token": "jwt_fresh",
            "refresh_token": "rt_rotated",
            "expires_in": 86400,
        },
    )

    def api(request: httpx.Request) -> httpx.Response:
        if request.headers["authorization"] == "Bearer jwt_fresh":
            return httpx.Response(200, json=FakeClient().get_me())
        return httpx.Response(401, json={"detail": "Unauthorized"})

    sent = _serve(monkeypatch, api)
    result = runner.invoke(cli_main.app, ["auth", "me", "--json"])

    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["username"] == "admin"
    assert [r.headers["authorization"] for r in sent] == [
        "Bearer jwt_device",
        "Bearer jwt_fresh",
    ]
    saved = json.loads((tmp_path / "credentials.json").read_text(encoding="utf-8"))
    assert (saved["access_token"], saved["refresh_token"]) == (
        "jwt_fresh",
        "rt_rotated",
    )


def test_read_token_refresh_invalid_grant_returns_none(monkeypatch, tmp_path: Path):
    import time as _time

    from sference_cli.device_auth import DeviceAuthError

    monkeypatch.setattr(cli_main, "CREDENTIALS_PATH", tmp_path / "credentials.json")
    monkeypatch.delenv("SFERENCE_API_KEY", raising=False)
    (tmp_path / "credentials.json").write_text(
        json.dumps(
            {
                "access_token": "jwt_stale",
                "refresh_token": "rt_revoked",
                "expires_at": _time.time() - 10,
            }
        ),
        encoding="utf-8",
    )

    def boom(*a, **k):
        raise DeviceAuthError("invalid_grant", "refresh token revoked")

    monkeypatch.setattr(cli_main, "refresh_tokens", boom)
    assert cli_main._read_token() is None


def test_models_list_json(monkeypatch):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(cli_main, "SferenceClient", FakeClient)
    result = runner.invoke(cli_main.app, ["models", "--json"])
    assert result.exit_code == 0
    payload = json.loads(result.stdout)
    assert payload["object"] == "list"
    ids = {m["id"] for m in payload["data"]}
    assert "deepseek-ai/DeepSeek-V4.1-Flash-1017" in ids
    assert "zai-org/GLM-5.3" in ids
    assert payload["data"][0]["capabilities"]["image_input"]["supported"] is True


def test_models_list_default(monkeypatch):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(cli_main, "SferenceClient", FakeClient)
    result = runner.invoke(cli_main.app, ["models", "list"])
    assert result.exit_code == 0
    lines = result.stdout.splitlines()
    assert lines[0].split() == [
        "id",
        "name",
        "modality",
        "context",
        "vision",
        "thinking",
        "tools",
        "note",
    ]
    # Full ids, never truncated: they are what users paste into --model.
    pinned = next(
        line
        for line in lines
        if line.startswith("deepseek-ai/DeepSeek-V4.1-Flash-1017 ")
    )
    assert "1M" in pinned
    alias = next(
        line for line in lines if line.startswith("deepseek-ai/DeepSeek-V4.1-Flash ")
    )
    assert "alias of deepseek-ai/DeepSeek-V4.1-Flash-1017; retired 2026-10-17" in alias


def test_embeddings_create_json(monkeypatch):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(cli_main, "SferenceClient", FakeClient)
    result = runner.invoke(
        cli_main.app,
        [
            "embeddings",
            "create",
            "--model",
            "Ettin/Ettin-Encoder-7B",
            "--input",
            "hello",
        ],
    )
    assert result.exit_code == 0
    payload = json.loads(result.stdout)
    assert payload["object"] == "list"
    assert payload["data"][0]["embedding"] == [0.1]


_DECISION_QUESTIONS = json.dumps(
    {
        "route": {
            "type": "choice",
            "criteria": {"billing": "Payments", "support": "Other"},
        },
        "urgency": {"type": "score", "criteria": ["Low", "High"]},
        "refund": {"type": "noul"},
    }
)


def test_decisions_create_prints_answers(monkeypatch):
    _with_fake_credential(monkeypatch)
    fake = FakeClient()
    monkeypatch.setattr(cli_main, "SferenceClient", lambda *a, **k: fake)
    result = runner.invoke(
        cli_main.app,
        [
            "decisions",
            "create",
            "--model",
            "Cloudflare/clef",
            "--state",
            "charged twice",
            "--questions",
            _DECISION_QUESTIONS,
        ],
    )
    assert result.exit_code == 0, result.output
    assert fake.decision_kwargs["state"] == "charged twice"
    assert set(fake.decision_kwargs["questions"]) == {"route", "urgency", "refund"}
    assert "billing (confidence 0.80)" in result.stdout
    assert "0.75 (confidence 0.75)" in result.stdout
    assert "p(true)=0.90" in result.stdout
    assert "input_tokens: 512" in result.stdout


def test_decisions_create_reads_json_state_and_questions_from_files(
    monkeypatch, tmp_path
):
    _with_fake_credential(monkeypatch)
    fake = FakeClient()
    monkeypatch.setattr(cli_main, "SferenceClient", lambda *a, **k: fake)
    questions = tmp_path / "questions.json"
    questions.write_text(_DECISION_QUESTIONS, encoding="utf-8")
    result = runner.invoke(
        cli_main.app,
        [
            "decisions",
            "create",
            "--model",
            "Cloudflare/clef",
            "--json",
            "--state-json",
            "@-",
            "--questions",
            f"@{questions}",
        ],
        input='{"ticket": "charged twice"}',
    )
    assert result.exit_code == 0, result.output
    assert fake.decision_kwargs["state"] == {"ticket": "charged twice"}
    assert json.loads(result.stdout)["answers"]["route"]["choice"] == "billing"


@pytest.mark.parametrize(
    "args, message",
    [
        (["--questions", "{}"], "exactly one of --state or --state-json"),
        (
            ["--state", "x", "--state-json", "1", "--questions", "{}"],
            "exactly one of --state or --state-json",
        ),
        (["--state", "x", "--questions", "[1]"], "must be a JSON object"),
        (["--state", "x", "--questions", "{nope"], "not valid JSON"),
        (
            ["--state", "x", "--questions", '{"q": {"type": "rank"}}'],
            "Invalid --questions",
        ),
    ],
)
def test_decisions_create_rejects_bad_input(monkeypatch, args, message):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(
        cli_main, "SferenceClient", lambda *a, **k: _RealDecisionClient()
    )
    result = runner.invoke(
        cli_main.app, ["decisions", "create", "--model", "Cloudflare/clef", *args]
    )
    assert result.exit_code == 1
    assert message in result.output


class _RealDecisionClient:
    """Runs the SDK's own payload validation without any HTTP."""

    def create_decision(self, **kwargs):
        from sference_sdk.models import CreateDecisionPayload

        CreateDecisionPayload.model_validate(kwargs)
        raise AssertionError("invalid input must not reach the API")


def test_batch_list_json(monkeypatch):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(cli_main, "SferenceClient", FakeClient)
    result = runner.invoke(cli_main.app, ["batch", "list", "--json"])
    assert result.exit_code == 0
    payload = json.loads(result.stdout)
    assert len(payload["items"]) == 2
    assert payload["items"][0]["id"] == "batch_1"


def test_batch_list_plain_table_includes_tokens(monkeypatch):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(cli_main, "SferenceClient", FakeClient)
    result = runner.invoke(cli_main.app, ["batch", "list"])
    assert result.exit_code == 0
    assert "tokens" in result.stdout
    assert "150" in result.stdout
    assert "batch_1" in result.stdout


def test_batch_submit_rejects_unknown_window():
    result = runner.invoke(
        cli_main.app,
        [
            "batch",
            "submit",
            "--input-file",
            "/tmp/does-not-need-to-exist-for-cli-parse.jsonl",
            "--window",
            "2h",
        ],
    )
    assert result.exit_code != 0
    out = f"{result.stdout}\n{result.stderr or ''}"
    assert "24h" in out


def _batch_stream(input_file: Path, *extra: str):
    return runner.invoke(
        cli_main.app,
        [
            "batch",
            "stream",
            "--input-file",
            str(input_file),
            "--poll-interval",
            "0",
            *extra,
        ],
    )


def test_batch_stream_submits_and_outputs_jsonl(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(cli_main, "SferenceClient", FakeClient)
    input_file = _batch_input(monkeypatch, tmp_path)
    result = _batch_stream(input_file)
    assert result.exit_code == 0
    assert "status=completed" in result.stderr
    assert result.stdout == '{"batch_id": "batch_1"}\n'
    assert (
        get_cached_batch_id(cache_key_from_file(input_file), "https://api.sference.com")
        is None
    )


def test_batch_stream_failed_batch_exits_1(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(cli_main, "SferenceClient", FakeFailedStreamClient)
    result = _batch_stream(_batch_input(monkeypatch, tmp_path))
    assert result.exit_code == 1
    assert "status=failed" in result.stderr


def test_batch_stream_reuses_a_finished_cached_batch(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    fake = FakeTrackingClient()
    monkeypatch.setattr(cli_main, "SferenceClient", lambda *a, **k: fake)
    input_file = _batch_input(monkeypatch, tmp_path)
    set_cached_batch(
        cache_key_from_file(input_file), "batch_1", "https://api.sference.com"
    )
    result = _batch_stream(input_file)
    assert result.exit_code == 0
    assert fake.submit_calls == 0
    assert "Resuming" not in result.stderr


def test_batch_stream_resumes_a_running_cached_batch_until_it_finishes(
    monkeypatch, tmp_path: Path
):
    """Ctrl-C then rerun: pick the batch back up and keep polling, don't resubmit."""
    _with_fake_credential(monkeypatch)
    statuses = iter(["running", "running", "completed"])

    def api(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/batches/batch_old":
            return httpx.Response(200, json=_batch("batch_old", next(statuses)))
        if request.url.path == "/v1/batches/batch_old/results.jsonl":
            return httpx.Response(200, content=b'{"custom_id": "r1"}\n')
        return httpx.Response(
            500, json={"detail": f"unexpected {request.method} {request.url.path}"}
        )

    sent = _serve(monkeypatch, api)
    input_file = _batch_input(monkeypatch, tmp_path)
    set_cached_batch(
        cache_key_from_file(input_file), "batch_old", "https://api.sference.com"
    )
    result = _batch_stream(input_file)

    assert result.exit_code == 0, result.output
    assert "Resuming batch batch_old" in result.stderr
    assert [r.method for r in sent] == ["GET"] * 4
    assert result.stdout == '{"custom_id": "r1"}\n'
    assert (
        get_cached_batch_id(cache_key_from_file(input_file), "https://api.sference.com")
        is None
    )


def test_batch_stream_resubmits_when_the_cached_batch_is_gone(
    monkeypatch, tmp_path: Path
):
    _with_fake_credential(monkeypatch)

    def api(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/batches/batch_gone":
            return httpx.Response(404, json={"detail": "not found"})
        if request.method == "POST" and request.url.path == "/v1/batches":
            return httpx.Response(201, json=_batch("batch_new", "completed"))
        if request.url.path == "/v1/batches/batch_new/results.jsonl":
            return httpx.Response(200, content=b'{"custom_id": "r1"}\n')
        return httpx.Response(
            500, json={"detail": f"unexpected {request.method} {request.url.path}"}
        )

    sent = _serve(monkeypatch, api)
    input_file = _batch_input(monkeypatch, tmp_path)
    set_cached_batch(
        cache_key_from_file(input_file), "batch_gone", "https://api.sference.com"
    )
    result = _batch_stream(input_file)

    assert result.exit_code == 0, result.output
    assert [(r.method, r.url.path) for r in sent][:2] == [
        ("GET", "/v1/batches/batch_gone"),
        ("POST", "/v1/batches"),
    ]
    assert result.stdout == '{"custom_id": "r1"}\n'


def test_batch_stream_no_cache_flag_resubmits(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    fake = FakeTrackingClient()
    monkeypatch.setattr(cli_main, "SferenceClient", lambda *a, **k: fake)
    input_file = _batch_input(monkeypatch, tmp_path)
    set_cached_batch(
        cache_key_from_file(input_file), "batch_1", "https://api.sference.com"
    )
    result = _batch_stream(input_file, "--no-cache")
    assert result.exit_code == 0
    assert fake.submit_calls == 1


def test_batch_wait_gives_up_at_timeout(monkeypatch):
    _with_fake_credential(monkeypatch)
    _serve(monkeypatch, lambda _r: httpx.Response(200, json=_batch("b", "running")))
    result = runner.invoke(
        cli_main.app,
        ["batch", "wait", "--batch-id", "b", "--timeout", "0", "--poll-interval", "0"],
    )
    assert result.exit_code == 1
    assert "Timed out waiting for batch b" in result.stderr
    assert "Raise --timeout" in result.stderr


def test_batch_status_json(monkeypatch):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(cli_main, "SferenceClient", FakeClient)
    result = runner.invoke(
        cli_main.app, ["batch", "status", "--batch-id", "batch_1", "--json"]
    )
    assert result.exit_code == 0
    payload = json.loads(result.stdout)
    assert payload["status"] == "completed"


@pytest.mark.parametrize(
    ("flags", "expected"),
    [
        (["--json"], '{\n  "username": "admin",\n  "role": "admin"\n}\n'),
        ([], "username  admin\nrole      admin\n"),
    ],
)
def test_auth_me_output(monkeypatch, flags: list[str], expected: str):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(cli_main, "SferenceClient", FakeClient)
    result = runner.invoke(cli_main.app, ["auth", "me", *flags])
    assert result.exit_code == 0
    assert result.stdout == expected


def test_batch_submit_wait_and_results_json(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(cli_main, "SferenceClient", FakeClient)
    input_file = tmp_path / "content.jsonl"
    input_file.write_text('{"content":"hello"}\n', encoding="utf-8")

    submit = runner.invoke(
        cli_main.app,
        [
            "batch",
            "submit",
            "--input-file",
            str(input_file),
            "--model",
            "Qwen/Qwen3.5-4B",
            "--json",
        ],
    )
    assert submit.exit_code == 0
    assert json.loads(submit.stdout)["id"] == "batch_1"

    wait = runner.invoke(
        cli_main.app, ["batch", "wait", "--batch-id", "batch_1", "--json"]
    )
    assert wait.exit_code == 0
    assert json.loads(wait.stdout)["status"] == "completed"

    results = runner.invoke(
        cli_main.app, ["batch", "results", "--batch-id", "batch_1", "--json"]
    )
    assert results.exit_code == 0
    assert json.loads(results.stdout)["output_url"] == "https://mock-s3.local/x"


def test_batch_cancel_json(monkeypatch):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(cli_main, "SferenceClient", FakeClient)
    result = runner.invoke(
        cli_main.app, ["batch", "cancel", "--batch-id", "batch_1", "--json"]
    )
    assert result.exit_code == 0
    payload = json.loads(result.stdout)
    assert payload["status"] == "cancelled"


def test_batch_download_results_jsonl(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(cli_main, "SferenceClient", FakeClient)
    out = tmp_path / "results.jsonl"
    result = runner.invoke(
        cli_main.app,
        ["batch", "download-results", "--batch-id", "batch_1", "--out", str(out)],
    )
    assert result.exit_code == 0
    assert out.exists()
    assert out.read_text(encoding="utf-8").strip() != ""


def test_auth_me_no_credential_exits(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(cli_main, "CREDENTIALS_PATH", tmp_path / "no_credentials.json")
    monkeypatch.delenv("SFERENCE_API_KEY", raising=False)
    result = runner.invoke(cli_main.app, ["auth", "me"])
    assert result.exit_code == 1
    out = (result.stdout or "") + (result.stderr or "")
    assert "No API credential" in out
    assert "auth login" in out


def test_auth_me_401_shows_friendly_message(monkeypatch):
    _with_fake_credential(monkeypatch)

    class UnauthorizedClient:
        def __init__(self, *args, **kwargs):
            pass

        def get_me(self):
            raise ApiError("401: {'detail': 'Unauthorized'}")

    monkeypatch.setattr(cli_main, "SferenceClient", UnauthorizedClient)
    result = runner.invoke(cli_main.app, ["auth", "me"])
    assert result.exit_code == 1
    out = (result.stdout or "") + (result.stderr or "")
    assert "401" in out or "Unauthorized" in out
    assert "auth login" in out


class FakeResponsesTailClient(FakeClient):
    def __init__(self, *args, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        self._tail_i = 0

    def list_responses_events(self, *, stream_id: str | None = None, **kwargs):
        self._tail_i += 1
        if self._tail_i == 1:
            return super().list_responses_events(stream_id=stream_id, **kwargs)
        return StreamEventList.model_validate(
            {"object": "list", "data": [], "has_more": False}
        )


def test_stream_create_list_status_archive(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(cli_main, "SferenceClient", FakeClient)
    r1 = runner.invoke(
        cli_main.app,
        ["stream", "create", "--name", "n1", "--window", "24h", "--json"],
    )
    assert r1.exit_code == 0
    assert json.loads(r1.stdout)["name"] == "daily-extraction"

    r2 = runner.invoke(cli_main.app, ["stream", "list", "--json"])
    assert r2.exit_code == 0
    assert len(json.loads(r2.stdout)["items"]) == 1

    r3 = runner.invoke(
        cli_main.app,
        [
            "stream",
            "status",
            "--stream-id",
            "123e4567-e89b-12d3-a456-426614174000",
            "--json",
        ],
    )
    assert r3.exit_code == 0
    assert json.loads(r3.stdout)["total_items"] == 1

    r4 = runner.invoke(
        cli_main.app,
        [
            "stream",
            "cancel",
            "--stream-id",
            "123e4567-e89b-12d3-a456-426614174000",
            "--json",
        ],
    )
    assert r4.exit_code == 0
    out = json.loads(r4.stdout)
    assert out["status"] == "cancelled"
    assert out["cancelled_at"] is not None

    r5 = runner.invoke(
        cli_main.app,
        [
            "stream",
            "archive",
            "--stream-id",
            "123e4567-e89b-12d3-a456-426614174000",
            "--json",
        ],
    )
    assert r5.exit_code == 0
    assert json.loads(r5.stdout)["status"] == "archived"


def test_stream_submit_jsonl(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(cli_main, "SferenceClient", FakeClient)
    p = tmp_path / "items.jsonl"
    p.write_text(
        '{"content":"x"}\n',
        encoding="utf-8",
    )
    r = runner.invoke(
        cli_main.app,
        [
            "stream",
            "submit",
            "--stream-id",
            "123e4567-e89b-12d3-a456-426614174000",
            "--input-file",
            str(p),
            "--model",
            "m",
            "--json",
        ],
    )
    assert r.exit_code == 0
    assert json.loads(r.stdout)["total_items"] == 1


_BASE_BODY = {
    "model": "m",
    "input": [{"role": "user", "content": "hello"}],
    "include_reasoning": True,
}


@pytest.mark.parametrize(
    ("flags", "body", "read_timeout"),
    [
        # Blocking by default, and the client outwaits the server's sync deadline.
        ([], _BASE_BODY, 1860.0),
        (["--background"], {**_BASE_BODY, "background": True}, 30.0),
        (
            ["--no-include-reasoning"],
            {**_BASE_BODY, "include_reasoning": False},
            1860.0,
        ),
        (["--enable-thinking"], {**_BASE_BODY, "enable_thinking": True}, 1860.0),
        (["--disable-thinking"], {**_BASE_BODY, "enable_thinking": False}, 1860.0),
        (["--timeout", "120"], _BASE_BODY, 120.0),
    ],
)
def test_responses_create_sends_the_flags(
    monkeypatch, flags: list[str], body: dict, read_timeout: float
):
    _with_fake_credential(monkeypatch)
    reply = {
        "id": "resp_1",
        "object": "response",
        "created_at": 1,
        "model": "m",
        "status": "completed",
    }
    sent = _serve(monkeypatch, lambda _r: httpx.Response(200, json=reply))
    r = runner.invoke(
        cli_main.app,
        ["responses", "create", "--model", "m", "--content", "hello", *flags],
    )
    assert r.exit_code == 0, r.output
    assert json.loads(r.stdout)["id"] == "resp_1"
    assert json.loads(sent[0].content) == body
    assert sent[0].extensions["timeout"]["read"] == read_timeout


def test_decisions_create_outwaits_the_servers_decision_deadline(monkeypatch):
    _with_fake_credential(monkeypatch)
    reply = json.loads(
        (FIXTURES / "createDecision" / "200.json").read_text(encoding="utf-8")
    )
    sent = _serve(monkeypatch, lambda _r: httpx.Response(200, json=reply))
    r = runner.invoke(
        cli_main.app,
        [
            "decisions",
            "create",
            "--model",
            "m",
            "--state",
            "x",
            "--questions",
            '{"ok": {"type": "noul"}}',
        ],
    )
    assert r.exit_code == 0, r.output
    assert sent[0].extensions["timeout"]["read"] == 45.0


def test_responses_result_returns_json(monkeypatch):
    _with_fake_credential(monkeypatch)

    class CompletedClient(FakeClient):
        def get_response(self, response_id: str):
            r = super().get_response(response_id)
            d = r.model_dump()
            d["id"] = response_id
            d["status"] = "completed"
            return FakeResult(d)

    monkeypatch.setattr(cli_main, "SferenceClient", CompletedClient)
    r = runner.invoke(
        cli_main.app,
        ["responses", "result", "--id", "resp_any", "--poll-interval", "0.01"],
    )
    assert r.exit_code == 0
    payload = json.loads(r.stdout)
    assert payload["object"] == "response"


def test_responses_tail_prints_event_then_interrupt(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(cli_main, "SferenceClient", FakeResponsesTailClient)
    ck = tmp_path / "ck.json"
    monkeypatch.setenv("SFERENCE_STREAM_CHECKPOINTS", str(ck))

    sleeps = 0

    def fake_sleep(_sec: float) -> None:
        nonlocal sleeps
        sleeps += 1
        if sleeps >= 2:
            raise KeyboardInterrupt()

    monkeypatch.setattr(cli_main.time, "sleep", fake_sleep)
    result = runner.invoke(
        cli_main.app,
        [
            "responses",
            "tail",
            "--stream-id",
            "123e4567-e89b-12d3-a456-426614174000",
            "--poll-interval",
            "0.001",
            "--no-checkpoint",
        ],
    )
    assert result.exit_code == 130
    assert "019d58a7" in result.stdout


@pytest.mark.parametrize(
    ("flags", "first_cursor"),
    [([], "019d58a7-2ece-7742-bc3e-69ba44168210"), (["--from-latest"], None)],
)
def test_responses_tail_resumes_from_checkpoint_then_follows_cursor(
    monkeypatch, tmp_path: Path, flags: list[str], first_cursor: str | None
) -> None:
    """Tail starts after the saved checkpoint (or ignores it with --from-latest),
    then pages from the last event it printed and saves that as the checkpoint."""
    from sference_sdk.checkpoint import load_checkpoint, save_checkpoint

    _with_fake_credential(monkeypatch)
    monkeypatch.setenv("SFERENCE_STREAM_CHECKPOINTS", str(tmp_path / "ck.json"))
    save_checkpoint(
        "https://api.sference.com",
        "__responses_events__",
        "tail-cursor",
        "019d58a7-2ece-7742-bc3e-69ba44168210",
    )

    class Track(FakeClient):
        def __init__(self) -> None:
            self.starting_after_calls: list[str | None] = []
            self._n = 0

        def list_responses_events(self, *, stream_id: str | None = None, **kwargs):
            self.starting_after_calls.append(kwargs.get("starting_after"))
            self._n += 1
            if self._n == 1:
                raw = json.loads(
                    (
                        FIXTURES / "V1ResponsesEventsListResponseEvents" / "200.json"
                    ).read_text(encoding="utf-8")
                )
                return StreamEventList.model_validate(raw)
            return StreamEventList.model_validate(
                {"object": "list", "data": [], "has_more": False}
            )

    tracker = Track()
    monkeypatch.setattr(cli_main, "SferenceClient", lambda *a, **k: tracker)

    sleeps = 0

    def fake_sleep(_sec: float) -> None:
        nonlocal sleeps
        sleeps += 1
        if sleeps >= 2:
            raise KeyboardInterrupt()

    monkeypatch.setattr(cli_main.time, "sleep", fake_sleep)
    result = runner.invoke(
        cli_main.app,
        [
            "responses",
            "tail",
            "--poll-interval",
            "0.001",
            "--consumer",
            "tail-cursor",
            *flags,
        ],
    )
    assert result.exit_code == 130
    assert "019d58a7" in result.stdout
    last = "019d58a7-2ece-7742-bc3e-69ba44168279"
    assert tracker.starting_after_calls[:2] == [first_cursor, last]
    assert (
        load_checkpoint(
            "https://api.sference.com", "__responses_events__", "tail-cursor"
        )
        == last
    )


@pytest.mark.parametrize(
    ("error", "hint"),
    [
        ("500: {'detail': 'boom'}", None),
        # A sync wait that times out server-side should point at --background.
        ("504: {'detail': 'timed out'}", "resubmit with --background"),
    ],
)
def test_api_error_prints_message_and_exits_1(
    monkeypatch, error: str, hint: str | None
):
    _with_fake_credential(monkeypatch)

    class FailingClient(FakeClient):
        def create_response(self, **kwargs):
            raise ApiError(error)

    monkeypatch.setattr(cli_main, "SferenceClient", FailingClient)
    result = runner.invoke(
        cli_main.app, ["responses", "create", "--model", "m", "--content", "hi"]
    )

    assert result.exit_code == 1
    assert error in result.stderr
    assert (hint in result.stderr) if hint else ("--background" not in result.stderr)


def test_launch_visible_in_root_help() -> None:
    result = runner.invoke(cli_main.app, ["--help"])
    assert result.exit_code == 0
    assert "launch" in result.stdout


def test_launch_uses_sference_model_env(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    _mock_launch_net(monkeypatch, tmp_path)
    monkeypatch.setattr(
        "sference_cli.launch.find_claude_executable", lambda: "/usr/local/bin/claude"
    )
    monkeypatch.setenv("SFERENCE_MODEL", "deepseek-ai/DeepSeek-V4-Flash-0731")
    result = runner.invoke(cli_main.app, ["launch", "claude", "--dry-run"])
    assert result.exit_code == 0
    assert "ANTHROPIC_MODEL=deepseek-ai/DeepSeek-V4-Flash-0731" in result.stdout


def test_claude_dry_run_prints_env(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    _mock_launch_net(monkeypatch, tmp_path)
    monkeypatch.setattr(
        "sference_cli.launch.find_claude_executable", lambda: "/usr/local/bin/claude"
    )
    result = runner.invoke(
        cli_main.app,
        [
            "launch",
            "claude",
            "--dry-run",
            "--model",
            "deepseek-ai/DeepSeek-V4-Flash",
            "--enable-tool-search",
        ],
    )
    assert result.exit_code == 0
    assert "ANTHROPIC_BASE_URL=https://api.sference.com" in result.stdout
    assert "ANTHROPIC_MODEL=deepseek-ai/DeepSeek-V4-Flash" in result.stdout
    assert "ANTHROPIC_DEFAULT_OPUS_MODEL=deepseek-ai/DeepSeek-V4-Flash" in result.stdout
    assert (
        "ANTHROPIC_DEFAULT_SONNET_MODEL=deepseek-ai/DeepSeek-V4-Flash" in result.stdout
    )
    assert (
        "ANTHROPIC_DEFAULT_HAIKU_MODEL=deepseek-ai/DeepSeek-V4-Flash" in result.stdout
    )
    assert (
        "ANTHROPIC_DEFAULT_FABLE_MODEL=deepseek-ai/DeepSeek-V4-Flash" in result.stdout
    )
    assert "CLAUDE_CODE_SUBAGENT_MODEL=deepseek-ai/DeepSeek-V4-Flash" in result.stdout
    assert "ANTHROPIC_AUTH_TOKEN=<redacted>" in result.stdout
    assert "ENABLE_TOOL_SEARCH=true" in result.stdout
    assert "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1" in result.stdout
    assert "CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT=1" in result.stdout
    assert "CLAUDE_CODE_AUTO_COMPACT_WINDOW=950000" in result.stdout
    assert "picker cache: 2 model(s) to prime" in result.stdout
    assert "command: /usr/local/bin/claude" in result.stdout


def test_claude_forwards_extra_args(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    _mock_launch_net(monkeypatch, tmp_path)
    monkeypatch.setattr(
        "sference_cli.launch.find_claude_executable", lambda: "/usr/local/bin/claude"
    )
    captured: dict = {}

    def fake_execvpe(path: str, args: list[str], env: dict[str, str]) -> None:
        captured["path"] = path
        captured["args"] = args
        captured["env"] = env
        raise SystemExit(0)

    monkeypatch.setattr("sference_cli.launch.os.execvpe", fake_execvpe)
    result = runner.invoke(cli_main.app, ["launch", "claude", "--resume", "abc"])
    assert result.exit_code == 0
    assert captured["path"] == "/usr/local/bin/claude"
    assert captured["args"][0] == "/usr/local/bin/claude"
    assert captured["args"][1] == "--settings"
    launch_settings = json.loads(captured["args"][2])
    assert launch_settings["env"]["ANTHROPIC_BASE_URL"] == "https://api.sference.com"
    # The token must NOT be in argv (ps-visible); env carries it.
    assert "ANTHROPIC_AUTH_TOKEN" not in launch_settings["env"]
    assert (
        launch_settings["env"]["ANTHROPIC_MODEL"]
        == "deepseek-ai/DeepSeek-V4.1-Flash-1017"
    )
    assert launch_settings["env"]["CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY"] == "1"
    assert captured["args"][3:] == ["--resume", "abc"]
    assert captured["env"]["ANTHROPIC_AUTH_TOKEN"] == "sk_fake_for_tests"
    assert captured["env"]["ANTHROPIC_MODEL"] == "deepseek-ai/DeepSeek-V4.1-Flash-1017"
    assert (
        captured["env"]["ANTHROPIC_DEFAULT_OPUS_MODEL"]
        == "deepseek-ai/DeepSeek-V4.1-Flash-1017"
    )
    assert (
        captured["env"]["ANTHROPIC_DEFAULT_SONNET_MODEL"]
        == "deepseek-ai/DeepSeek-V4.1-Flash-1017"
    )
    assert (
        captured["env"]["ANTHROPIC_DEFAULT_HAIKU_MODEL"]
        == "deepseek-ai/DeepSeek-V4.1-Flash-1017"
    )
    assert (
        captured["env"]["ANTHROPIC_DEFAULT_FABLE_MODEL"]
        == "deepseek-ai/DeepSeek-V4.1-Flash-1017"
    )
    assert (
        captured["env"]["CLAUDE_CODE_SUBAGENT_MODEL"]
        == "deepseek-ai/DeepSeek-V4.1-Flash-1017"
    )
    assert (
        captured["env"]["ANTHROPIC_SMALL_FAST_MODEL"]
        == "deepseek-ai/DeepSeek-V4.1-Flash-1017"
    )
    assert captured["env"]["CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY"] == "1"
    assert (
        captured["env"]["CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT"] == "1"
    )


def test_claude_missing_binary_exits(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    _mock_launch_net(monkeypatch, tmp_path)
    monkeypatch.setattr("sference_cli.launch.find_claude_executable", lambda: None)
    result = runner.invoke(cli_main.app, ["launch", "claude", "--dry-run"])
    assert result.exit_code == 1
    out = (result.stdout or "") + (result.stderr or "")
    assert "not found on PATH" in out


def test_claude_requires_credential(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(cli_main, "CREDENTIALS_PATH", tmp_path / "no_credentials.json")
    monkeypatch.delenv("SFERENCE_API_KEY", raising=False)
    result = runner.invoke(cli_main.app, ["launch", "claude", "--dry-run"])
    assert result.exit_code == 1
    out = (result.stdout or "") + (result.stderr or "")
    assert "No API credential" in out


@pytest.fixture
def pi_home(monkeypatch, tmp_path: Path) -> Path:
    """An isolated pi agent dir, a pi on PATH, and exec captured instead of run."""
    agent_dir = tmp_path / "agent"
    monkeypatch.setenv("PI_CODING_AGENT_DIR", str(agent_dir))
    monkeypatch.delenv("SFERENCE_API_KEY", raising=False)
    monkeypatch.delenv("SFERENCE_BASE_URL", raising=False)
    monkeypatch.delenv("SFERENCE_MODEL", raising=False)
    monkeypatch.setattr(launch_mod, "find_pi_executable", lambda: "/usr/local/bin/pi")
    return agent_dir


_PI_SPEC = "npm:@sference/pi"
_PI_OLD_SPEC = "npm:@sference/pi@0.7.0"


def _launch_pi(
    monkeypatch,
    pi_home: Path,
    *args: str,
    npm_fails: bool = False,
    stale_pin_left_behind: bool = False,
) -> tuple[object, list[tuple[list, dict]], list[list[str]]]:
    """Run ``launch pi`` with pi's package commands simulated.

    ``pi install <spec>`` and ``pi remove <spec>`` manage settings.json the way
    the real pi does: an npm spec identifies one package, so installing a new
    pin replaces an older one — unless ``stale_pin_left_behind`` simulates a
    pi that leaves the old declaration in place. ``npm_fails`` fails every
    install. Returns the result, the exec'd pi invocations, and the package
    commands that ran.
    """
    pi_calls: list[list[str]] = []
    execs: list[tuple[list, dict]] = []

    def fake_run(cmd: list, **_: object) -> subprocess.CompletedProcess:
        args = [str(part) for part in cmd]
        pi_calls.append(args)
        if npm_fails:
            return subprocess.CompletedProcess(
                args, 1, "", "npm ERR! network unreachable"
            )
        settings = pi_home / "settings.json"
        data = (
            json.loads(settings.read_text(encoding="utf-8"))
            if settings.exists()
            else {}
        )
        packages = data.get("packages", [])
        if args[1] == "install":
            spec = args[2]
            if not stale_pin_left_behind:
                packages = [
                    source
                    for source in packages
                    if not source.startswith("npm:@sference/pi@")
                ]
            packages.append(spec)
        elif args[1] == "remove":
            packages = [source for source in packages if source != args[2]]
        data["packages"] = packages
        settings.parent.mkdir(parents=True, exist_ok=True)
        settings.write_text(json.dumps(data), encoding="utf-8")
        return subprocess.CompletedProcess(args, 0, "Installed", "")

    monkeypatch.setattr(launch_mod.subprocess, "run", fake_run)
    monkeypatch.setattr(
        launch_mod, "_exec", lambda binary, cmd, env: execs.append((cmd, env))
    )
    return runner.invoke(cli_main.app, ["launch", "pi", *args]), execs, pi_calls


def test_pi_installs_the_published_package_and_execs_pi(monkeypatch, pi_home: Path):
    """A first launch installs the npm package — unpinned, so pi's own
    update flow can move it — and retires the local copy pre-npm CLIs
    bundled."""
    _with_fake_credential(monkeypatch)
    legacy = pi_home / "extensions" / "sference"
    legacy.mkdir(parents=True)
    (legacy / launch_mod.PI_EXTENSION_MARKER).write_text("stale\n")

    result, execs, pi_calls = _launch_pi(monkeypatch, pi_home, "--", "/path/to/project")

    assert result.exit_code == 0, result.output
    assert pi_calls == [["/usr/local/bin/pi", "install", _PI_SPEC]]
    assert json.loads((pi_home / "settings.json").read_text())["packages"] == [_PI_SPEC]
    # The npm package replaces the bundled copy this CLI used to maintain.
    assert not legacy.exists()
    assert "pi extension installed from npm (@sference/pi)" in result.output
    cmd, env = execs[0]
    assert cmd == [
        "/usr/local/bin/pi",
        "--provider",
        "sference",
        "--model",
        "deepseek-v4.1-flash-1214",
        "--models",
        "sference/**",
        "/path/to/project",
    ]
    assert env["SFERENCE_API_KEY"] == "sk_fake_for_tests"
    assert env["SFERENCE_BASE_URL"] == "https://api.sference.com/v1"


@pytest.mark.parametrize(
    ("env_model", "args", "expected"),
    [
        ("zai-org/GLM-5.3", [], "deepseek-v4.1-flash-1214"),
        ("glm-5.3-priority", [], "deepseek-v4.1-flash-1214"),
        ("zai-org/GLM-5.3", ["--model", "glm-5.3-flex"], "glm-5.3-flex"),
    ],
)
def test_pi_ignores_sference_model_but_accepts_explicit_picker_ids(
    monkeypatch, pi_home: Path, env_model, args, expected
):
    monkeypatch.setenv("SFERENCE_MODEL", env_model)
    result, calls, _ = _launch_pi(monkeypatch, pi_home, *args)
    assert result.exit_code == 0, result.output
    cmd, _ = calls[0]
    assert cmd[cmd.index("--model") + 1] == expected


def test_pi_is_quiet_when_the_pinned_version_is_installed(monkeypatch, pi_home: Path):
    pi_home.mkdir()
    (pi_home / "settings.json").write_text(json.dumps({"packages": [_PI_SPEC]}))
    result, execs, pi_calls = _launch_pi(monkeypatch, pi_home)
    assert result.exit_code == 0, result.output
    # The declaration matches, so pi is not even asked to install anything.
    assert pi_calls == []
    assert "pi extension" not in result.output
    assert execs


def test_pi_replaces_a_versioned_declaration(monkeypatch, pi_home: Path):
    """A versioned declaration (a manual pin) still names the package, and
    pi matches by name, so installing the unpinned spec replaces it."""
    pi_home.mkdir()
    (pi_home / "settings.json").write_text(json.dumps({"packages": [_PI_OLD_SPEC]}))
    result, _, pi_calls = _launch_pi(monkeypatch, pi_home)
    assert result.exit_code == 0, result.output
    assert pi_calls == [["/usr/local/bin/pi", "install", _PI_SPEC]]
    assert json.loads((pi_home / "settings.json").read_text())["packages"] == [_PI_SPEC]


def test_pi_cleans_up_a_versioned_declaration_left_behind(monkeypatch, pi_home: Path):
    """pi replaces same-name declarations; if it ever left the old one
    behind, the launcher removes it so exactly one copy loads."""
    pi_home.mkdir()
    (pi_home / "settings.json").write_text(json.dumps({"packages": [_PI_OLD_SPEC]}))
    result, _, pi_calls = _launch_pi(monkeypatch, pi_home, stale_pin_left_behind=True)
    assert result.exit_code == 0, result.output
    assert pi_calls == [
        ["/usr/local/bin/pi", "install", _PI_SPEC],
        ["/usr/local/bin/pi", "remove", _PI_OLD_SPEC],
    ]
    assert json.loads((pi_home / "settings.json").read_text())["packages"] == [_PI_SPEC]


def test_pi_keeps_a_declared_copy_when_npm_is_unreachable(monkeypatch, pi_home: Path):
    pi_home.mkdir()
    (pi_home / "settings.json").write_text(json.dumps({"packages": [_PI_OLD_SPEC]}))
    result, execs, _ = _launch_pi(monkeypatch, pi_home, npm_fails=True)
    assert result.exit_code == 0, result.output
    assert f"keeping {_PI_OLD_SPEC}" in result.output
    assert json.loads((pi_home / "settings.json").read_text())["packages"] == [
        _PI_OLD_SPEC
    ]
    assert execs  # pi still launches with the declared extension


def test_pi_keeps_the_bundled_copy_when_npm_is_unreachable(monkeypatch, pi_home: Path):
    legacy = pi_home / "extensions" / "sference"
    legacy.mkdir(parents=True)
    (legacy / launch_mod.PI_EXTENSION_MARKER).write_text("stale\n")
    result, execs, _ = _launch_pi(monkeypatch, pi_home, npm_fails=True)
    assert result.exit_code == 0, result.output
    assert "existing local copy stays in place" in result.output
    assert legacy.exists()
    assert execs


def test_pi_exits_when_no_extension_can_serve_pi(monkeypatch, pi_home: Path):
    """Without the extension pi has no sference provider, so a failed install
    with nothing to fall back on is an error, not a broken pi session."""
    _with_fake_credential(monkeypatch)
    result, execs, _ = _launch_pi(monkeypatch, pi_home, npm_fails=True)
    assert result.exit_code == 1
    assert not execs  # pi is never exec'd without its provider
    out = (result.stdout or "") + (result.stderr or "")
    assert "could not install the pi extension" in out
    assert "check the network and retry" in out


def test_pi_leaves_a_user_maintained_local_copy_alone(monkeypatch, pi_home: Path):
    """A local copy the user maintains is not ours to delete, and while it
    is all that serves pi (npm unreachable), the models.json sference block is
    theirs too — their extension may rely on it."""
    own = pi_home / "extensions" / "sference"
    own.mkdir(parents=True)
    (own / "index.ts").write_text("// mine\n")
    models_json = pi_home / "models.json"
    models_json.write_text(
        json.dumps(
            {
                "providers": {
                    "sference": {
                        "baseUrl": "https://their-proxy.example/v1",
                        "apiKey": "sk_theirs",
                        "models": [{"id": "m", "name": "m"}],
                    }
                }
            }
        )
    )
    result, execs, _ = _launch_pi(monkeypatch, pi_home, npm_fails=True)
    assert result.exit_code == 0, result.output
    assert execs
    assert (own / "index.ts").read_text() == "// mine\n"
    assert "@sference/pi package takes precedence" in result.output
    assert json.loads(models_json.read_text())["providers"]["sference"] == {
        "baseUrl": "https://their-proxy.example/v1",
        "apiKey": "sk_theirs",
        "models": [{"id": "m", "name": "m"}],
    }


def test_pi_removes_the_provider_block_earlier_launchers_wrote(
    monkeypatch, pi_home: Path
):
    _with_fake_credential(monkeypatch)
    pi_home.mkdir()
    models_json = pi_home / "models.json"
    models_json.write_text(
        json.dumps(
            {
                "providers": {
                    "sference": {
                        "api": "openai-responses",
                        "baseUrl": "https://api.sference.com/v1",
                        "apiKey": "sk_stale_plaintext",
                        "models": [{"id": "m", "name": "m"}],
                        "modelOverrides": {"m": {"maxTokens": 1}},
                    },
                    "other": {"baseUrl": "http://localhost"},
                }
            }
        )
    )
    result, _, _ = _launch_pi(monkeypatch, pi_home)
    assert result.exit_code == 0, result.output
    data = json.loads(models_json.read_text())
    # The static list and plaintext key go; the user's own overrides stay.
    assert data["providers"] == {
        "sference": {"modelOverrides": {"m": {"maxTokens": 1}}},
        "other": {"baseUrl": "http://localhost"},
    }

    models_json.write_text(
        json.dumps({"providers": {"sference": {"apiKey": "sk_x", "models": []}}})
    )
    _launch_pi(monkeypatch, pi_home)
    assert json.loads(models_json.read_text()) == {"providers": {}}


def test_pi_warns_about_catalog_override_keys_without_overwriting_user_settings(
    monkeypatch, pi_home: Path
):
    pi_home.mkdir()
    path = pi_home / "models.json"
    overrides = {"zai-org/GLM-5.3": {"maxTokens": 1}, "glm-5.3": {"maxTokens": 2}}
    original = json.dumps({"providers": {"sference": {"modelOverrides": overrides}}})
    path.write_text(original)
    result, _, _ = _launch_pi(monkeypatch, pi_home)
    assert result.exit_code == 0, result.output
    assert "modelOverrides" in result.output
    assert "zai-org/GLM-5.3" in result.output
    assert "glm-5.3" in result.output
    assert path.read_text() == original


def test_pi_prefers_its_own_stored_login(monkeypatch, pi_home: Path):
    _with_fake_credential(monkeypatch)
    pi_home.mkdir()
    (pi_home / "auth.json").write_text(
        json.dumps({"sference": {"type": "oauth", "access": "a", "refresh": "r"}})
    )
    result, calls, _ = _launch_pi(monkeypatch, pi_home)
    assert result.exit_code == 0
    _, env = calls[0]
    assert "SFERENCE_API_KEY" not in env


def test_pi_never_borrows_the_cli_sso_login(monkeypatch, pi_home: Path):
    """The CLI's SSO JWT expires in 24 h and pi cannot refresh it, so pi gets
    no credential and signs in on its own instead."""
    monkeypatch.setattr(cli_main, "_read_token", lambda: "eyJ.device.jwt")
    result, calls, _ = _launch_pi(monkeypatch, pi_home)
    assert result.exit_code == 0
    _, env = calls[0]
    assert "SFERENCE_API_KEY" not in env
    assert "/login sference" in result.output


def test_pi_is_handed_an_api_key(monkeypatch, pi_home: Path):
    _with_fake_credential(monkeypatch)
    result, calls, _ = _launch_pi(monkeypatch, pi_home)
    assert result.exit_code == 0
    _, env = calls[0]
    assert env["SFERENCE_API_KEY"] == "sk_fake_for_tests"
    assert "/login sference" not in result.output


def test_pi_never_inherits_an_exported_device_jwt(monkeypatch, pi_home: Path):
    """A JWT exported in the shell would reach pi through the environment, count
    as configured, and keep pi from ever offering its own login."""
    monkeypatch.setenv("SFERENCE_API_KEY", "eyJ.exported.jwt")
    monkeypatch.setattr(cli_main, "_read_token", lambda: "eyJ.exported.jwt")
    result, calls, _ = _launch_pi(monkeypatch, pi_home)
    assert result.exit_code == 0
    _, env = calls[0]
    assert "SFERENCE_API_KEY" not in env
    assert "/login sference" in result.output


def test_pi_uses_an_exported_api_key_over_the_cli_sso_login(monkeypatch, pi_home: Path):
    """The CLI's sign-in wins in _read_token, but pi can only use the exported
    sk_ key, so that is what it gets (and what the launcher reports)."""
    monkeypatch.setenv("SFERENCE_API_KEY", "sk_exported")
    monkeypatch.setattr(cli_main, "_read_token", lambda: "eyJ.device.jwt")
    result, calls, _ = _launch_pi(monkeypatch, pi_home)
    assert result.exit_code == 0
    _, env = calls[0]
    assert env["SFERENCE_API_KEY"] == "sk_exported"
    assert "not signed in" not in result.output

    dry, _, _ = _launch_pi(monkeypatch, pi_home, "--dry-run")
    assert "SFERENCE_API_KEY=<redacted>" in dry.output


def test_pi_launches_without_a_credential(monkeypatch, pi_home: Path):
    """pi can sign in on its own (/login sference), so no CLI login is required."""
    monkeypatch.setattr(cli_main, "_read_token", lambda: None)
    result, calls, _ = _launch_pi(monkeypatch, pi_home)
    assert result.exit_code == 0
    _, env = calls[0]
    assert "SFERENCE_API_KEY" not in env
    assert "not signed in" in result.output


def test_pi_dry_run_changes_nothing(monkeypatch, pi_home: Path):
    _with_fake_credential(monkeypatch)
    result, execs, pi_calls = _launch_pi(
        monkeypatch, pi_home, "--dry-run", "--model", "glm-5.3-flex"
    )
    assert result.exit_code == 0
    assert not execs
    assert pi_calls == []
    assert not pi_home.exists()
    assert f"package: {_PI_SPEC}" in result.output
    assert "SFERENCE_API_KEY=<redacted>" in result.output
    assert "sk_fake_for_tests" not in result.output
    assert "--model glm-5.3-flex --models sference/**" in result.output


def test_pi_missing_binary_exits(monkeypatch):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr("sference_cli.launch.find_pi_executable", lambda: None)
    result = runner.invoke(cli_main.app, ["launch", "pi", "--dry-run"])
    assert result.exit_code == 1
    out = (result.stdout or "") + (result.stderr or "")
    assert "not found on PATH" in out


def _opencode_entry(
    model_id: str, *, thinking: bool = True, alias_of: str | None = None
) -> dict:
    """A ``GET /v1/models`` item as the API serves it (the fields the launcher reads)."""
    return {
        "id": model_id,
        "modality": "text_generation",
        "alias_of": alias_of,
        "capabilities": {"thinking": {"supported": thinking}},
    }


# GLM-5.2 is an alias served by GLM-5.3 weights (always reasons); DeepSeek can turn
# thinking off; clef is not a thinking model.
_FAKE_OPENCODE_ENTRIES = [
    _opencode_entry("zai-org/GLM-5.2", alias_of="zai-org/GLM-5.3"),
    _opencode_entry("deepseek-ai/DeepSeek-V4.1-Flash-1017"),
    _opencode_entry("Cloudflare/clef", thinking=False),
]
_FAKE_OPENCODE_MODELS = {e["id"] for e in _FAKE_OPENCODE_ENTRIES}


def test_opencode_dry_run_prints_config(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(
        "sference_cli.launch.find_opencode_executable",
        lambda: "/usr/local/bin/opencode",
    )
    monkeypatch.setattr(
        "sference_cli.launch._opencode_config_path", lambda: tmp_path / "opencode.json"
    )
    monkeypatch.setattr(
        "sference_cli.launch.fetch_sference_model_entries",
        lambda *a: _FAKE_OPENCODE_ENTRIES,
    )
    result = runner.invoke(
        cli_main.app,
        ["launch", "opencode", "--dry-run", "--model", "deepseek-ai/DeepSeek-V4-Flash"],
    )
    assert result.exit_code == 0
    assert "Wrote provider 'sference' to" in result.stdout
    assert "baseURL: https://api.sference.com/v1" in result.stdout
    assert "model: deepseek-ai/DeepSeek-V4-Flash" in result.stdout
    assert "apiKey: {env:SFERENCE_API_KEY}" in result.stdout
    assert (
        "command: /usr/local/bin/opencode --model sference/deepseek-ai/DeepSeek-V4-Flash"
        in result.stdout
    )


def test_opencode_writes_config(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(
        "sference_cli.launch.find_opencode_executable",
        lambda: "/usr/local/bin/opencode",
    )
    config_path = tmp_path / "opencode.json"
    monkeypatch.setattr(
        "sference_cli.launch._opencode_config_path", lambda: config_path
    )
    monkeypatch.setattr(
        "sference_cli.launch.fetch_sference_model_entries",
        lambda *a: _FAKE_OPENCODE_ENTRIES,
    )
    runner.invoke(cli_main.app, ["launch", "opencode", "--dry-run"])
    assert config_path.exists()
    data = json.loads(config_path.read_text())
    provider = data["provider"]["sference"]
    assert provider["npm"] == "@ai-sdk/openai-compatible"
    assert provider["name"] == "Sference"
    assert provider["options"]["baseURL"] == "https://api.sference.com/v1"
    assert provider["options"]["apiKey"] == "{env:SFERENCE_API_KEY}"
    assert data["model"] == f"sference/{launch_mod.DEFAULT_MODEL}"
    assert (
        provider["models"][launch_mod.DEFAULT_MODEL]["name"] == launch_mod.DEFAULT_MODEL
    )
    # all fetched models appear in the picker
    for m in _FAKE_OPENCODE_MODELS:
        assert m in provider["models"]


def test_opencode_writes_thinking_variants(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(
        "sference_cli.launch.find_opencode_executable",
        lambda: "/usr/local/bin/opencode",
    )
    config_path = tmp_path / "opencode.json"
    monkeypatch.setattr(
        "sference_cli.launch._opencode_config_path", lambda: config_path
    )
    monkeypatch.setattr(
        "sference_cli.launch.fetch_sference_model_entries",
        lambda *a: _FAKE_OPENCODE_ENTRIES,
    )
    runner.invoke(cli_main.app, ["launch", "opencode", "--dry-run"])
    data = json.loads(config_path.read_text())
    models = data["provider"]["sference"]["models"]
    # opencode merges a variant's keys straight into the model options; the
    # openai-compatible provider only forwards a TOP-LEVEL reasoningEffort. A nested
    # {"options": {...}} variant (0.3.1) was read by nothing and sent the default.
    for model_id in ("zai-org/GLM-5.2", "deepseek-ai/DeepSeek-V4.1-Flash-1017"):
        for level, variant in models[model_id]["variants"].items():
            assert variant == {"reasoningEffort": level}
    # DeepSeek can turn thinking off, so it offers every level including none.
    assert set(models["deepseek-ai/DeepSeek-V4.1-Flash-1017"]["variants"]) == {
        "none",
        "medium",
        "high",
        "xhigh",
    }
    # GLM-5.2 is served by GLM-5.3 weights, which cannot turn thinking off: the API
    # 400s reasoning_effort=none, so no none variant.
    assert set(models["zai-org/GLM-5.2"]["variants"]) == {"medium", "high", "xhigh"}
    # A non-thinking model gets no variants at all.
    assert "variants" not in models["Cloudflare/clef"]


def test_opencode_variants_without_model_list_omit_none(monkeypatch, tmp_path: Path):
    """Fetch failed (offline): the launcher cannot tell whether a model can turn
    thinking off, so it offers the levels every thinking model accepts, never none."""
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(
        "sference_cli.launch.find_opencode_executable",
        lambda: "/usr/local/bin/opencode",
    )
    config_path = tmp_path / "opencode.json"
    monkeypatch.setattr(
        "sference_cli.launch._opencode_config_path", lambda: config_path
    )

    def offline(*_a):
        raise OSError("offline")

    monkeypatch.setattr("sference_cli.launch.fetch_sference_model_entries", offline)
    result = runner.invoke(cli_main.app, ["launch", "opencode", "--dry-run"])
    assert result.exit_code == 0, result.output
    models = json.loads(config_path.read_text())["provider"]["sference"]["models"]
    assert set(models) == {launch_mod.DEFAULT_MODEL}  # just the default model
    assert models[launch_mod.DEFAULT_MODEL]["variants"] == {
        level: {"reasoningEffort": level} for level in ("medium", "high", "xhigh")
    }


def test_opencode_merges_existing_config(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(
        "sference_cli.launch.find_opencode_executable",
        lambda: "/usr/local/bin/opencode",
    )
    config_path = tmp_path / "opencode.json"
    # Pre-existing user config: another provider + a default model + keybinds.
    config_path.write_text(
        json.dumps(
            {
                "model": "anthropic/claude-sonnet-4-5",
                "keybinds": {"ctrl_k": "open"},
                "provider": {"openai": {"options": {"apiKey": "sk_user_openai"}}},
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(
        "sference_cli.launch._opencode_config_path", lambda: config_path
    )
    monkeypatch.setattr(
        "sference_cli.launch.fetch_sference_model_entries",
        lambda *a: _FAKE_OPENCODE_ENTRIES,
    )
    result = runner.invoke(
        cli_main.app,
        [
            "launch",
            "opencode",
            "--dry-run",
            "--model",
            "deepseek-ai/DeepSeek-V4-Flash-0731",
        ],
    )
    assert result.exit_code == 0
    data = json.loads(config_path.read_text())
    # User config preserved...
    assert data["keybinds"] == {"ctrl_k": "open"}
    assert data["provider"]["openai"]["options"]["apiKey"] == "sk_user_openai"
    # ...default model overwritten to Sference...
    assert data["model"] == "sference/deepseek-ai/DeepSeek-V4-Flash-0731"
    # ...and sference merged in with all fetched models.
    sference = data["provider"]["sference"]
    assert sference["options"]["baseURL"] == "https://api.sference.com/v1"
    assert (
        sference["models"]["deepseek-ai/DeepSeek-V4-Flash-0731"]["name"]
        == "deepseek-ai/DeepSeek-V4-Flash-0731"
    )
    for m in _FAKE_OPENCODE_MODELS:
        assert m in sference["models"]


def test_opencode_refuses_unparseable_existing_config(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(
        "sference_cli.launch.find_opencode_executable",
        lambda: "/usr/local/bin/opencode",
    )
    config_path = tmp_path / "opencode.json"
    config_path.write_text("{not valid json", encoding="utf-8")
    monkeypatch.setattr(
        "sference_cli.launch._opencode_config_path", lambda: config_path
    )
    result = runner.invoke(cli_main.app, ["launch", "opencode", "--dry-run"])
    assert result.exit_code == 1
    out = (result.stdout or "") + (result.stderr or "")
    assert "Could not parse existing opencode config" in out
    # File left untouched.
    assert config_path.read_text() == "{not valid json"


def test_opencode_forwards_extra_args(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(
        "sference_cli.launch.find_opencode_executable",
        lambda: "/usr/local/bin/opencode",
    )
    monkeypatch.setattr(
        "sference_cli.launch._opencode_config_path", lambda: tmp_path / "opencode.json"
    )
    captured: dict = {}

    def fake_execvpe(path: str, args: list[str], env: dict[str, str]) -> None:
        captured["path"] = path
        captured["args"] = args
        captured["env"] = env
        raise SystemExit(0)

    monkeypatch.setattr("sference_cli.launch.os.execvpe", fake_execvpe)
    monkeypatch.setattr(
        "sference_cli.launch.fetch_sference_model_entries",
        lambda *a: _FAKE_OPENCODE_ENTRIES,
    )
    result = runner.invoke(
        cli_main.app, ["launch", "opencode", "--", "/path/to/project"]
    )
    assert result.exit_code == 0
    assert captured["path"] == "/usr/local/bin/opencode"
    assert captured["args"] == [
        "/usr/local/bin/opencode",
        "--model",
        f"sference/{launch_mod.DEFAULT_MODEL}",
        "/path/to/project",
    ]
    assert captured["env"]["SFERENCE_API_KEY"] == "sk_fake_for_tests"


def test_opencode_missing_binary_exits(monkeypatch):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr("sference_cli.launch.find_opencode_executable", lambda: None)
    result = runner.invoke(cli_main.app, ["launch", "opencode", "--dry-run"])
    assert result.exit_code == 1
    out = (result.stdout or "") + (result.stderr or "")
    assert "not found on PATH" in out


def test_opencode_requires_credential(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(cli_main, "CREDENTIALS_PATH", tmp_path / "no_credentials.json")
    monkeypatch.delenv("SFERENCE_API_KEY", raising=False)
    result = runner.invoke(cli_main.app, ["launch", "opencode", "--dry-run"])
    assert result.exit_code == 1
    out = (result.stdout or "") + (result.stderr or "")
    assert "No API credential" in out


def _codex_overrides(args: list[str]) -> dict[str, str]:
    """The ``-c key=value`` pairs in a codex argv, keyed by config path."""
    return dict(args[i + 1].split("=", 1) for i, a in enumerate(args) if a == "-c")


def _capture_codex_exec(monkeypatch) -> dict:
    captured: dict = {}

    def fake_execvpe(path: str, args: list[str], env: dict[str, str]) -> None:
        captured.update(path=path, args=args, env=env)
        raise SystemExit(0)

    monkeypatch.setattr("sference_cli.launch.os.execvpe", fake_execvpe)
    return captured


def test_codex_configures_provider_via_overrides(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setattr(
        "sference_cli.launch.find_codex_executable", lambda: "/usr/local/bin/codex"
    )
    entries = [{**_opencode_entry(launch_mod.DEFAULT_MODEL), "context_tokens": 202752}]
    monkeypatch.setattr(
        "sference_cli.launch.fetch_sference_model_entries", lambda *a: entries
    )
    # No readable bundled catalog: the provider overrides alone (catalog tests below).
    monkeypatch.setattr("sference_cli.launch.bundled_codex_catalog", lambda *a: None)
    captured = _capture_codex_exec(monkeypatch)
    result = runner.invoke(
        cli_main.app, ["launch", "codex", "--", "exec", "fix the bug"]
    )
    assert result.exit_code == 0, result.output
    args = captured["args"]
    assert args[0] == "/usr/local/bin/codex"
    assert args[-4:] == ["--model", launch_mod.DEFAULT_MODEL, "exec", "fix the bug"]
    assert _codex_overrides(args) == {
        "model_provider": '"sference"',
        "model_providers.sference.name": '"Sference"',
        "model_providers.sference.base_url": '"https://api.sference.com/v1"',
        "model_providers.sference.env_key": '"SFERENCE_API_KEY"',
        "model_providers.sference.wire_api": '"responses"',
        "model_reasoning_effort": '"medium"',
        # /v1/responses takes no hosted tools. Sub-agents (multi_agent) stay on.
        "web_search": '"disabled"',
        "model_context_window": "202752",
    }
    assert captured["env"]["SFERENCE_API_KEY"] == "sk_fake_for_tests"
    # Nothing written to the user's Codex config.
    assert not (tmp_path / ".codex").exists()


def test_codex_offline_omits_context_window(monkeypatch):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(
        "sference_cli.launch.find_codex_executable", lambda: "/usr/local/bin/codex"
    )

    def offline(*_a):
        raise OSError("offline")

    monkeypatch.setattr("sference_cli.launch.fetch_sference_model_entries", offline)
    captured = _capture_codex_exec(monkeypatch)
    result = runner.invoke(
        cli_main.app,
        ["launch", "codex", "--model", "deepseek-ai/DeepSeek-V4.1-Flash-1017"],
    )
    assert result.exit_code == 0, result.output
    assert "model_context_window" not in _codex_overrides(captured["args"])
    assert captured["args"][-2:] == ["--model", "deepseek-ai/DeepSeek-V4.1-Flash-1017"]


def test_codex_dry_run_redacts_key(monkeypatch):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(
        "sference_cli.launch.find_codex_executable", lambda: "/usr/local/bin/codex"
    )
    monkeypatch.setattr(
        "sference_cli.launch.fetch_sference_model_entries", lambda *a: []
    )
    result = runner.invoke(cli_main.app, ["launch", "codex", "--dry-run"])
    assert result.exit_code == 0
    assert "base_url: https://api.sference.com/v1" in result.stdout
    assert "command: /usr/local/bin/codex -c model_provider=" in result.stdout
    assert "sk_fake_for_tests" not in result.stdout


@pytest.mark.parametrize(
    ("config", "warned"),
    [
        (
            'model = "gpt-6-sol"\n[agents]\ndefault_subagent_model = "gpt-6-luna"\n',
            True,
        ),
        ('agents.default_subagent_model = "gpt-6-luna"\n', True),
        ('model = "gpt-6-sol"\n[agents]\nmax_depth = 2\n', False),
    ],
)
def test_codex_warns_on_pinned_subagent_model(
    monkeypatch, tmp_path: Path, config: str, warned: bool
):
    _with_fake_credential(monkeypatch)
    (tmp_path / "config.toml").write_text(config, encoding="utf-8")
    monkeypatch.setenv("CODEX_HOME", str(tmp_path))
    monkeypatch.setattr(
        "sference_cli.launch.find_codex_executable", lambda: "/usr/local/bin/codex"
    )
    monkeypatch.setattr(
        "sference_cli.launch.fetch_sference_model_entries", lambda *a: []
    )
    result = runner.invoke(cli_main.app, ["launch", "codex", "--dry-run"])
    assert result.exit_code == 0
    assert ("default_subagent_model" in result.output) is warned


# Shapes from `codex debug models --bundled` (Codex 0.161): GPT-6 entries run in
# responses-lite / code mode; gpt-5.5 is the plain entry the launcher templates from.
_CODEX_LITE_ENTRY = {
    "slug": "gpt-6-luna",
    "use_responses_lite": True,
    "tool_mode": "code_mode_only",
    "multi_agent_version": "v2",
    "apply_patch_tool_type": "freeform",
}
_CODEX_PLAIN_ENTRY = {
    "slug": "gpt-5.5",
    "display_name": "GPT-5.5",
    "use_responses_lite": False,
    "tool_mode": None,
    "multi_agent_version": None,
    "apply_patch_tool_type": "freeform",
    "prefer_websockets": True,
    "supports_search_tool": True,
    "service_tiers": [{"id": "priority"}],
    "model_messages": {"instructions_template": "You are Codex."},
    "context_window": 272000,
}


def test_codex_catalog_template_skips_gpt_only_entries():
    assert (
        launch_mod.codex_catalog_template([_CODEX_LITE_ENTRY, _CODEX_PLAIN_ENTRY])
        is _CODEX_PLAIN_ENTRY
    )
    assert launch_mod.codex_catalog_template([_CODEX_LITE_ENTRY]) is None


def test_codex_model_catalog_lists_sference_models():
    entries = [
        {
            **_opencode_entry("zai-org/GLM-5.3"),
            "display_name": "GLM-5.3",
            "context_tokens": 202752,
        },
        {
            **_opencode_entry("deepseek-ai/DeepSeek-V4.1-Flash-1017"),
            "capabilities": {"image_input": {"supported": True}},
        },
    ]
    catalog = launch_mod.build_codex_model_catalog(_CODEX_PLAIN_ENTRY, entries)
    glm, kimi = catalog["models"]
    assert [glm["slug"], kimi["slug"]] == [
        "zai-org/GLM-5.3",
        "deepseek-ai/DeepSeek-V4.1-Flash-1017",
    ]
    assert glm["display_name"] == "GLM-5.3"
    assert (glm["context_window"], glm["max_context_window"]) == (202752, 202752)
    # No context_tokens: the template's window is kept.
    assert kimi["context_window"] == 272000
    assert glm["input_modalities"] == ["text"]
    assert kimi["input_modalities"] == ["text", "image"]
    for model in catalog["models"]:
        # The modes /v1/responses can't serve are off whatever the template says.
        assert model["use_responses_lite"] is False
        assert model["apply_patch_tool_type"] is None
        assert model["prefer_websockets"] is False
        assert model["supports_search_tool"] is False
        assert model["service_tiers"] == []
        # Codex's own instructions are kept.
        assert model["model_messages"] == {"instructions_template": "You are Codex."}
    # The template itself is not mutated.
    assert _CODEX_PLAIN_ENTRY["apply_patch_tool_type"] == "freeform"


def test_codex_writes_catalog_and_passes_it(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setattr(
        "sference_cli.launch.find_codex_executable", lambda: "/usr/local/bin/codex"
    )
    entries = [
        _opencode_entry("zai-org/GLM-5.2"),
        _opencode_entry("deepseek-ai/DeepSeek-V4.1-Flash-1017"),
    ]
    monkeypatch.setattr(
        "sference_cli.launch.fetch_sference_model_entries", lambda *a: entries
    )
    monkeypatch.setattr(
        "sference_cli.launch.bundled_codex_catalog",
        lambda *a: [_CODEX_LITE_ENTRY, _CODEX_PLAIN_ENTRY],
    )
    captured = _capture_codex_exec(monkeypatch)
    result = runner.invoke(cli_main.app, ["launch", "codex"])
    assert result.exit_code == 0, result.output
    path = tmp_path / ".sference" / "codex" / "models.json"
    assert _codex_overrides(captured["args"])["model_catalog_json"] == json.dumps(
        str(path)
    )
    written = json.loads(path.read_text(encoding="utf-8"))
    assert [m["slug"] for m in written["models"]] == [
        "zai-org/GLM-5.2",
        "deepseek-ai/DeepSeek-V4.1-Flash-1017",
    ]
    assert not (tmp_path / ".codex").exists()


def test_codex_dry_run_does_not_write_catalog(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setattr(
        "sference_cli.launch.find_codex_executable", lambda: "/usr/local/bin/codex"
    )
    monkeypatch.setattr(
        "sference_cli.launch.fetch_sference_model_entries",
        lambda *a: [_opencode_entry("zai-org/GLM-5.2")],
    )
    monkeypatch.setattr(
        "sference_cli.launch.bundled_codex_catalog", lambda *a: [_CODEX_PLAIN_ENTRY]
    )
    result = runner.invoke(cli_main.app, ["launch", "codex", "--dry-run"])
    assert result.exit_code == 0, result.output
    assert (
        "model_catalog_json:" in result.output
        and "(1 Sference models)" in result.output
    )
    assert not (tmp_path / ".sference" / "codex").exists()


def test_codex_warns_without_bundled_catalog(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setattr(
        "sference_cli.launch.find_codex_executable", lambda: "/usr/local/bin/codex"
    )
    monkeypatch.setattr(
        "sference_cli.launch.fetch_sference_model_entries",
        lambda *a: [_opencode_entry("zai-org/GLM-5.2")],
    )
    monkeypatch.setattr(
        "sference_cli.launch.bundled_codex_catalog", lambda *a: [_CODEX_LITE_ENTRY]
    )
    captured = _capture_codex_exec(monkeypatch)
    result = runner.invoke(cli_main.app, ["launch", "codex"])
    assert result.exit_code == 0, result.output
    assert "could not read Codex's model catalog" in result.output
    assert "model_catalog_json" not in _codex_overrides(captured["args"])


def test_bundled_codex_catalog_handles_failures(monkeypatch):
    def boom(*_a, **_k):
        raise subprocess.CalledProcessError(2, "codex")

    monkeypatch.setattr("sference_cli.launch.subprocess.run", boom)
    assert launch_mod.bundled_codex_catalog("codex") is None

    class Proc:
        stdout = "not json"

    monkeypatch.setattr("sference_cli.launch.subprocess.run", lambda *a, **k: Proc())
    assert launch_mod.bundled_codex_catalog("codex") is None

    Proc.stdout = json.dumps({"models": [_CODEX_PLAIN_ENTRY]})
    assert launch_mod.bundled_codex_catalog("codex") == [_CODEX_PLAIN_ENTRY]


def test_codex_missing_binary_exits(monkeypatch):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr("sference_cli.launch.find_codex_executable", lambda: None)
    result = runner.invoke(cli_main.app, ["launch", "codex", "--dry-run"])
    assert result.exit_code == 1
    out = (result.stdout or "") + (result.stderr or "")
    assert "not found on PATH" in out


def test_stale_access_token_recovers_by_refreshing(monkeypatch, tmp_path: Path):
    """The cached token is used until it nears expiry, so a token invalidated
    server-side only shows up as a 401 — that is when the CLI refreshes."""
    monkeypatch.setattr(cli_main, "CREDENTIALS_PATH", tmp_path / "credentials.json")
    monkeypatch.setattr(cli_main, "_warned", set())
    monkeypatch.setattr(cli_main, "_device_grant_dead", False)
    monkeypatch.delenv("SFERENCE_API_KEY", raising=False)
    _write_device_creds(tmp_path / "credentials.json")
    monkeypatch.setattr(
        cli_main,
        "refresh_tokens",
        lambda *a, **k: {
            "access_token": "jwt_recovered",
            "token_type": "bearer",
            "expires_in": 86400,
            "refresh_token": "rt_recovered",
        },
    )

    assert cli_main._recover_from_unauthorized() == "jwt_recovered"
    data = json.loads((tmp_path / "credentials.json").read_text(encoding="utf-8"))
    assert data["access_token"] == "jwt_recovered"
    assert data["refresh_token"] == "rt_recovered"


def test_revoked_grant_falls_back_to_the_api_key(monkeypatch, tmp_path: Path, capsys):
    """A revoked grant must not strand a caller who also has a usable key."""
    from sference_cli.device_auth import DeviceAuthError

    monkeypatch.setattr(cli_main, "CREDENTIALS_PATH", tmp_path / "credentials.json")
    monkeypatch.setattr(cli_main, "_warned", set())
    monkeypatch.setattr(cli_main, "_device_grant_dead", False)
    monkeypatch.setenv("SFERENCE_API_KEY", "sk_from_the_environment")
    _write_device_creds(tmp_path / "credentials.json")

    def revoked(*_a, **_k):
        raise DeviceAuthError("invalid_grant", "This grant was revoked — sign in again")

    monkeypatch.setattr(cli_main, "refresh_tokens", revoked)

    assert cli_main._recover_from_unauthorized() == "sk_from_the_environment"
    err = capsys.readouterr().err
    assert "no longer signed in" in err
    assert "Continuing with SFERENCE_API_KEY" in err
    # The dead grant stops shadowing the key for the rest of the command.
    assert cli_main._device_grant_dead is True
    assert cli_main._read_token() == "sk_from_the_environment"


def test_revoked_grant_without_a_key_gives_up_once(monkeypatch, tmp_path: Path):
    """No key to fall back to: say so, and do not re-refresh on every later call."""
    from sference_cli.device_auth import DeviceAuthError

    monkeypatch.setattr(cli_main, "CREDENTIALS_PATH", tmp_path / "credentials.json")
    monkeypatch.setattr(cli_main, "_warned", set())
    monkeypatch.setattr(cli_main, "_device_grant_dead", False)
    monkeypatch.delenv("SFERENCE_API_KEY", raising=False)
    _write_device_creds(tmp_path / "credentials.json")

    attempts: list[int] = []

    def revoked(*_a, **_k):
        attempts.append(1)
        raise DeviceAuthError("invalid_grant", "This grant was revoked — sign in again")

    monkeypatch.setattr(cli_main, "refresh_tokens", revoked)

    assert cli_main._recover_from_unauthorized() is None
    assert cli_main._recover_from_unauthorized() is None
    assert len(attempts) == 1, "a grant known to be dead is not retried"


def test_api_key_401_is_not_retried(monkeypatch, tmp_path: Path):
    """An sk_ key that 401s is simply wrong — there is nothing to recover to, so
    retrying would only repeat the request."""
    import typer

    monkeypatch.setattr(cli_main, "CREDENTIALS_PATH", tmp_path / "credentials.json")
    monkeypatch.setattr(cli_main, "_device_grant_dead", False)
    monkeypatch.setenv("SFERENCE_API_KEY", "sk_from_the_environment")
    monkeypatch.setattr(cli_main, "_active_client", MagicMock())

    calls: list[int] = []

    def boom():
        calls.append(1)
        raise ApiError("401: {'detail': 'Unauthorized'}")

    with pytest.raises(typer.Exit):
        cli_main._call_api(boom)
    assert len(calls) == 1


def test_stale_token_401_is_retried_with_the_refreshed_credential(
    monkeypatch, tmp_path: Path
):
    """The whole point: a command that 401s on a stale device token refreshes
    and succeeds, instead of dying and telling the user to log in again."""
    monkeypatch.setattr(cli_main, "CREDENTIALS_PATH", tmp_path / "credentials.json")
    monkeypatch.setattr(cli_main, "_warned", set())
    monkeypatch.setattr(cli_main, "_device_grant_dead", False)
    monkeypatch.delenv("SFERENCE_API_KEY", raising=False)
    _write_device_creds(tmp_path / "credentials.json")
    monkeypatch.setattr(
        cli_main,
        "refresh_tokens",
        lambda *a, **k: {
            "access_token": "jwt_recovered",
            "token_type": "bearer",
            "expires_in": 86400,
            "refresh_token": "rt_recovered",
        },
    )
    client = MagicMock()
    monkeypatch.setattr(cli_main, "_active_client", client)

    attempts: list[int] = []

    def flaky():
        attempts.append(1)
        if len(attempts) == 1:
            raise ApiError("401: {'detail': 'Unauthorized'}")
        return {"username": "dev", "role": "admin"}

    assert cli_main._call_api(flaky) == {"username": "dev", "role": "admin"}
    assert len(attempts) == 2
    client.set_api_key.assert_called_once_with("jwt_recovered")


def test_retry_that_401s_again_does_not_loop(monkeypatch, tmp_path: Path):
    import typer

    monkeypatch.setattr(cli_main, "CREDENTIALS_PATH", tmp_path / "credentials.json")
    monkeypatch.setattr(cli_main, "_warned", set())
    monkeypatch.setattr(cli_main, "_device_grant_dead", False)
    monkeypatch.delenv("SFERENCE_API_KEY", raising=False)
    _write_device_creds(tmp_path / "credentials.json")
    monkeypatch.setattr(
        cli_main,
        "refresh_tokens",
        lambda *a, **k: {
            "access_token": "jwt_still_bad",
            "token_type": "bearer",
            "expires_in": 86400,
            "refresh_token": "rt_new",
        },
    )
    monkeypatch.setattr(cli_main, "_active_client", MagicMock())

    attempts: list[int] = []

    def always_401():
        attempts.append(1)
        raise ApiError("401: {'detail': 'Unauthorized'}")

    with pytest.raises(typer.Exit):
        cli_main._call_api(always_401)
    assert len(attempts) == 2, "one retry, then the 401 stands"


def test_call_api_401_hint_suppressed_for_dead_grant(monkeypatch, capsys):
    """The recovery hook already said the device is signed out, in specific
    terms; the generic 401 hint would only repeat 'run sference auth login'."""
    import typer

    def boom():
        raise ApiError("401: {'detail': 'Unauthorized'}")

    monkeypatch.setattr(cli_main, "_device_grant_dead", True)
    try:
        cli_main._call_api(boom)
    except typer.Exit as exc:
        assert exc.exit_code == 1
    assert "Unauthorized (401)" not in capsys.readouterr().err

    monkeypatch.setattr(cli_main, "_device_grant_dead", False)
    try:
        cli_main._call_api(boom)
    except typer.Exit as exc:
        assert exc.exit_code == 1
    assert "Unauthorized (401)" in capsys.readouterr().err


# ── launch claude: gateway model discovery ────────────────────────────────────


def test_claude_primes_picker_cache(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    calls = _mock_launch_net(monkeypatch, tmp_path)
    monkeypatch.setattr(
        "sference_cli.launch.find_claude_executable", lambda: "/usr/local/bin/claude"
    )
    monkeypatch.setattr(
        "sference_cli.launch.os.execvpe",
        lambda *_a: (_ for _ in ()).throw(SystemExit(0)),
    )
    result = runner.invoke(cli_main.app, ["launch", "claude"])
    assert result.exit_code == 0
    entries, base_url = calls["primed"]
    assert base_url == "https://api.sference.com"
    assert [e["id"] for e in entries] == [
        "zai-org/GLM-5.2",
        "deepseek-ai/DeepSeek-V4.1-Flash-1017",
    ]
    # The cache actually landed under the temp CLAUDE_CONFIG_DIR.
    cache = json.loads((tmp_path / "cache" / "gateway-models.json").read_text())
    assert cache["baseUrl"] == "https://api.sference.com"
    assert [m["id"] for m in cache["models"]] == [
        "zai-org/GLM-5.2",
        "deepseek-ai/DeepSeek-V4.1-Flash-1017",
    ]
    assert cache["models"][0]["display_name"] == "GLM 5.2 via Sference"
    assert "1048k context" in cache["models"][0]["description"]


def test_claude_models_option_overrides_picker(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    calls = _mock_launch_net(monkeypatch, tmp_path)
    monkeypatch.setattr(
        "sference_cli.launch.find_claude_executable", lambda: "/usr/local/bin/claude"
    )
    monkeypatch.setattr(
        "sference_cli.launch.os.execvpe",
        lambda *_a: (_ for _ in ()).throw(SystemExit(0)),
    )
    result = runner.invoke(cli_main.app, ["launch", "claude", "--models", "a/b, c/d"])
    assert result.exit_code == 0
    entries, _ = calls["primed"]
    assert [e["id"] for e in entries] == ["a/b", "c/d"]


def test_claude_prime_failure_is_warn_only(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(cli_main, "_read_device_credentials", lambda: None)
    monkeypatch.setattr(
        "sference_cli.launch.fetch_sference_model_entries",
        lambda base, key: list(_FAKE_ENTRIES),
    )
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path))
    monkeypatch.setattr(
        "sference_cli.launch.prime_picker_cache",
        lambda *_a: (_ for _ in ()).throw(OSError("disk full")),
    )
    monkeypatch.setattr(
        "sference_cli.launch.find_claude_executable", lambda: "/usr/local/bin/claude"
    )
    monkeypatch.setattr(
        "sference_cli.launch.os.execvpe",
        lambda *_a: (_ for _ in ()).throw(SystemExit(0)),
    )
    result = runner.invoke(cli_main.app, ["launch", "claude"])
    assert result.exit_code == 0
    assert "could not prime" in (result.stderr or "")


def test_claude_catalog_fetch_failure_exits(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    monkeypatch.setattr(cli_main, "_read_device_credentials", lambda: None)
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path))

    def boom(base, key):
        raise urllib.error.URLError("nope")

    monkeypatch.setattr("sference_cli.launch.fetch_sference_model_entries", boom)
    result = runner.invoke(cli_main.app, ["launch", "claude", "--dry-run"])
    assert result.exit_code == 1
    out = (result.stdout or "") + (result.stderr or "")
    assert "could not fetch models" in out


def test_fetch_sference_model_entries_strips_v1_suffix(monkeypatch):
    """#46 regression: fetch hit /v1/v1/models for OpenAI-style base URLs.

    launch pi/opencode/codex pass the /v1-suffixed base; the catalog fetch must
    resolve it to exactly one /v1.
    """
    import sference_cli._discovery as discovery

    seen: dict = {}

    class _Resp:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

        def read(self):
            return json.dumps(
                {
                    "data": [
                        {"id": "m", "modality": "text_generation"},
                        {"id": "d", "modality": "decisions"},
                    ]
                }
            ).encode()

    def fake_urlopen(req, timeout=0):
        seen["url"] = req.full_url
        return _Resp()

    monkeypatch.setattr(discovery.urllib.request, "urlopen", fake_urlopen)
    entries = discovery.fetch_sference_model_entries("https://api.sference.com/v1", "k")
    assert seen["url"] == "https://api.sference.com/v1/models"
    assert entries == [{"id": "m", "modality": "text_generation"}]


_STREAM_ID = "123e4567-e89b-12d3-a456-426614174000"


def _capture_create_response(monkeypatch) -> list[dict]:
    calls: list[dict] = []

    class CapturingClient(FakeClient):
        def create_response(
            self, *, model: str, input: list, metadata: dict | None = None, **kwargs
        ):
            calls.append(
                {"model": model, "input": input, "metadata": metadata, **kwargs}
            )
            return super().create_response(
                model=model, input=input, metadata=metadata, **kwargs
            )

    monkeypatch.setattr(cli_main, "SferenceClient", CapturingClient)
    return calls


def test_stream_submit_queues_background_responses(monkeypatch, tmp_path: Path):
    """Stream items are async work: each line becomes a background response
    tagged with the stream and the 24h window, not a blocking realtime call."""
    _with_fake_credential(monkeypatch)
    monkeypatch.delenv("SFERENCE_MODEL", raising=False)
    calls = _capture_create_response(monkeypatch)
    p = tmp_path / "items.jsonl"
    p.write_text(
        "\n".join(
            [
                json.dumps({"content": "plain"}),
                json.dumps({"input": "bare body", "max_output_tokens": 64}),
                json.dumps(
                    {
                        "custom_id": "r3",
                        "method": "POST",
                        "url": "/v1/chat/completions",
                        "body": {
                            "model": "zai-org/GLM-5.3",
                            "messages": [{"role": "user", "content": "chat"}],
                            "max_tokens": 32,
                        },
                    }
                ),
            ]
        ),
        encoding="utf-8",
    )
    r = runner.invoke(
        cli_main.app,
        ["stream", "submit", "--stream-id", _STREAM_ID, "--input-file", str(p)],
    )
    assert r.exit_code == 0, r.output
    assert len(calls) == 3
    for call in calls:
        assert call["background"] is True
        assert call["metadata"]["stream_id"] == _STREAM_ID
        assert call["metadata"]["completion_window"] == "24h"
    assert calls[0]["model"] == launch_mod.DEFAULT_MODEL
    assert calls[0]["input"] == [{"role": "user", "content": "plain"}]
    assert calls[1]["max_output_tokens"] == 64
    assert calls[2]["model"] == "zai-org/GLM-5.3"
    assert calls[2]["input"] == [{"role": "user", "content": "chat"}]
    assert calls[2]["max_output_tokens"] == 32
    assert calls[2]["metadata"]["custom_id"] == "r3"
    assert "Queued 3 response(s)" in r.stdout


def test_stream_submit_rejects_bad_line_before_submitting(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)
    calls = _capture_create_response(monkeypatch)
    p = tmp_path / "items.jsonl"
    p.write_text('{"content": "ok"}\n{"input": "x", "tools": []}\n', encoding="utf-8")
    r = runner.invoke(
        cli_main.app,
        ["stream", "submit", "--stream-id", _STREAM_ID, "--input-file", str(p)],
    )
    assert r.exit_code == 1
    assert "Line 2: unsupported field(s) tools" in r.output
    assert calls == []


def test_responses_create_defaults_to_catalog_model(monkeypatch):
    _with_fake_credential(monkeypatch)
    monkeypatch.delenv("SFERENCE_MODEL", raising=False)
    calls = _capture_create_response(monkeypatch)
    r = runner.invoke(cli_main.app, ["responses", "create", "--content", "hello"])
    assert r.exit_code == 0, r.output
    assert calls[0]["model"] == "deepseek-ai/DeepSeek-V4.1-Flash-1017"


def test_responses_create_model_from_env(monkeypatch):
    _with_fake_credential(monkeypatch)
    monkeypatch.setenv("SFERENCE_MODEL", "zai-org/GLM-5.3")
    calls = _capture_create_response(monkeypatch)
    r = runner.invoke(cli_main.app, ["responses", "create", "--content", "hello"])
    assert r.exit_code == 0, r.output
    assert calls[0]["model"] == "zai-org/GLM-5.3"


def test_base_url_env_reaches_client(monkeypatch):
    _with_fake_credential(monkeypatch)
    monkeypatch.setenv("SFERENCE_BASE_URL", "http://localhost:8000/")
    seen: dict = {}

    class RecordingClient(FakeClient):
        def __init__(self, *args, **kwargs):
            seen.update(kwargs)

    monkeypatch.setattr(cli_main, "SferenceClient", RecordingClient)
    r = runner.invoke(cli_main.app, ["auth", "me"])
    assert r.exit_code == 0, r.output
    assert seen["base_url"] == "http://localhost:8000"


def test_batch_submit_invalid_jsonl_exits_cleanly(monkeypatch, tmp_path: Path):
    _with_fake_credential(monkeypatch)

    class ParsingClient(FakeClient):
        def submit_batch(self, **kwargs):
            raise ValueError("Unsupported JSONL line format at line 1")

    monkeypatch.setattr(cli_main, "SferenceClient", ParsingClient)
    p = tmp_path / "bad.jsonl"
    p.write_text('{"nope": 1}\n', encoding="utf-8")
    r = runner.invoke(cli_main.app, ["batch", "submit", "--input-file", str(p)])
    assert r.exit_code == 1
    assert "Unsupported JSONL line format at line 1" in r.output
    assert r.exception is None or isinstance(r.exception, SystemExit)


def test_fetch_model_entries_skips_retired_and_non_text(monkeypatch):
    import io

    from sference_cli import _discovery as discovery

    payload = {
        "data": [
            {"id": "live", "modality": "text_generation"},
            {
                "id": "retired-alias",
                "modality": "text_generation",
                "alias_of": "live",
                "retires_on": "2000-01-01",
            },
            {
                "id": "future-retire",
                "modality": "text_generation",
                "retires_on": "2999-01-01",
            },
            {"id": "clef", "modality": "decisions"},
        ]
    }
    monkeypatch.setattr(
        discovery.urllib.request,
        "urlopen",
        lambda *a, **k: io.BytesIO(json.dumps(payload).encode()),
    )
    ids = [
        e["id"]
        for e in discovery.fetch_sference_model_entries("https://api.example", "k")
    ]
    assert ids == ["live", "future-retire"]
