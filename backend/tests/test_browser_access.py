import json
import os
import re
import stat
import subprocess
import sys
from pathlib import Path

from history_samples import seed_history_sample
from httpx import AsyncClient

from test_lens.config import settings

BACKEND_DIR = Path(__file__).resolve().parent.parent


def _cli_env() -> dict[str, str]:
    return {
        **os.environ,
        "DATABASE_URL": settings.database_url,
        "REDIS_URL": settings.redis_url,
    }


def _write_password_file(tmp_path: Path, password: str) -> Path:
    path = tmp_path / f"{password}.pw"
    path.write_text(password + "\n", encoding="utf-8")
    path.chmod(stat.S_IRUSR | stat.S_IWUSR)
    return path


def run_admin_cli(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-m", "test_lens.identity.cli", *args],
        cwd=BACKEND_DIR,
        env=_cli_env(),
        capture_output=True,
        text=True,
        timeout=30,
    )


def create_user(tmp_path: Path, username: str, password: str, user_id: str | None = None) -> str:
    password_file = _write_password_file(tmp_path, password)
    args = ["create-user", "--username", username, "--password-file", str(password_file)]
    if user_id is not None:
        args.extend(["--id", user_id])
    result = run_admin_cli(*args)
    assert result.returncode == 0, result.stderr or result.stdout
    match = re.search(r"usr_[A-Za-z0-9_]+", result.stdout)
    assert match, result.stdout
    return match.group(0)


def cookie_value(response) -> str:
    header = response.headers.get("set-cookie", "")
    return header.split(";", 1)[0]


def cookie_name(response) -> str:
    return cookie_value(response).split("=", 1)[0]


async def test_session_revocation(
    anonymous_client: AsyncClient, tmp_path: Path, monkeypatch
) -> None:
    monkeypatch.setattr(settings, "session_cookie_secure", True)
    user_id = create_user(tmp_path, "alice", "alice-password-1", "usr_alice")

    login = await anonymous_client.post(
        "/api/v1/session", json={"username": "alice", "password": "alice-password-1"}
    )
    assert login.status_code == 200, login.text
    assert login.json()["user"] == {"id": user_id, "username": "alice", "is_admin": False}
    cookie = cookie_value(login)
    set_cookie = login.headers["set-cookie"].lower()
    assert "httponly" in set_cookie
    assert "samesite=lax" in set_cookie
    assert "secure" in set_cookie

    current = await anonymous_client.get("/api/v1/session", headers={"Cookie": cookie})
    assert current.status_code == 200, current.text
    assert current.json()["user"]["id"] == user_id
    csrf = login.json()["csrf_token"]
    saved = await anonymous_client.post(
        "/api/v1/exploration-requests",
        json={
            "url": "https://example.org/systems",
            "goal": "重新登录后找回",
            "authorized_origins": ["https://example.org"],
            "budget": {"max_steps": 2, "max_model_calls": 1, "max_duration_ms": 10_000},
        },
        headers={
            "Cookie": cookie,
            "X-CSRF-Token": csrf,
            "Idempotency-Key": "session-owner-request-1",
        },
    )
    assert saved.status_code == 201, saved.text

    deleted = await anonymous_client.delete(
        "/api/v1/session",
        headers={"Cookie": cookie},
    )
    assert deleted.status_code == 204, deleted.text
    old = await anonymous_client.get("/api/v1/session", headers={"Cookie": cookie})
    assert old.status_code == 401, old.text
    assert old.json()["code"] == "UNAUTHENTICATED"

    # 禁用账号后旧会话失效，且不能再次登录。
    second = await anonymous_client.post(
        "/api/v1/session", json={"username": "alice", "password": "alice-password-1"}
    )
    assert second.status_code == 200, second.text
    second_cookie = cookie_value(second)
    recovered = await anonymous_client.get(
        "/api/v1/exploration-requests", headers={"Cookie": second_cookie}
    )
    assert recovered.status_code == 200, recovered.text
    assert recovered.json()["total"] == 1
    disabled = run_admin_cli("disable-user", "--username", "alice")
    assert disabled.returncode == 0, disabled.stderr or disabled.stdout
    blocked = await anonymous_client.get("/api/v1/session", headers={"Cookie": second_cookie})
    assert blocked.status_code == 401, blocked.text
    denied_login = await anonymous_client.post(
        "/api/v1/session", json={"username": "alice", "password": "alice-password-2"}
    )
    assert denied_login.status_code == 401, denied_login.text

    # 重置密码后旧会话失效，旧密码不能登录，新密码可以。
    bob_id = create_user(tmp_path, "bob", "bob-password-1", "usr_bob")
    bob_login = await anonymous_client.post(
        "/api/v1/session", json={"username": "bob", "password": "bob-password-1"}
    )
    assert bob_login.status_code == 200, bob_login.text
    bob_cookie = cookie_value(bob_login)
    assert bob_login.json()["user"]["id"] == bob_id
    new_password_file = _write_password_file(tmp_path, "bob-password-2")
    reset = run_admin_cli(
        "reset-password", "--username", "bob", "--password-file", str(new_password_file)
    )
    assert reset.returncode == 0, reset.stderr or reset.stdout
    stale = await anonymous_client.get("/api/v1/session", headers={"Cookie": bob_cookie})
    assert stale.status_code == 401, stale.text
    old_password = await anonymous_client.post(
        "/api/v1/session", json={"username": "bob", "password": "bob-password-1"}
    )
    assert old_password.status_code == 401, old_password.text
    new_password = await anonymous_client.post(
        "/api/v1/session", json={"username": "bob", "password": "bob-password-2"}
    )
    assert new_password.status_code == 200, new_password.text
    assert cookie_name(new_password).startswith("test_lens_session")

    # 失败提示不区分账号是否存在，重复失败会被限制。
    unknown = await anonymous_client.post(
        "/api/v1/session", json={"username": "nobody", "password": "wrong"}
    )
    wrong = await anonymous_client.post(
        "/api/v1/session", json={"username": "bob", "password": "wrong"}
    )
    assert unknown.status_code == wrong.status_code == 401
    assert unknown.json()["message"] == wrong.json()["message"]
    for _ in range(5):
        await anonymous_client.post(
            "/api/v1/session", json={"username": "nobody", "password": "wrong"}
        )
    limited = await anonymous_client.post(
        "/api/v1/session", json={"username": "nobody", "password": "wrong"}
    )
    assert limited.status_code == 429, limited.text


async def _login(factory, username: str, password: str) -> AsyncClient:
    http = factory()
    response = await http.post("/api/v1/session", json={"username": username, "password": password})
    assert response.status_code == 200, response.text
    http.headers["X-CSRF-Token"] = response.json()["csrf_token"]
    return http


async def test_target_selection(
    anonymous_client: AsyncClient, client_factory, tmp_path: Path, monkeypatch
) -> None:
    create_user(tmp_path, "alice", "alice-password-1", "usr_alice")
    create_user(tmp_path, "bob", "bob-password-1", "usr_bob")
    targets = [
        {
            "id": "site-a",
            "name": "站点甲",
            "entry_url": "http://127.0.0.1:4999/app/",
            "allowed_origins": ["http://127.0.0.1:4999"],
            "dependency_origins": ["http://127.0.0.1:4998"],
            "login_mode": "none",
        },
        {
            "id": "site-b",
            "name": "站点乙",
            "entry_url": "https://bob.example/",
            "login_mode": "manual",
        },
    ]
    monkeypatch.setattr(settings, "browser_targets", json.dumps(targets))

    alice = await _login(client_factory, "alice", "alice-password-1")
    bob = await _login(client_factory, "bob", "bob-password-1")

    listed = await alice.get("/api/v1/browser-targets")
    assert listed.status_code == 200, listed.text
    assert listed.json() == {
        "items": [
            {
                "id": "site-a",
                "name": "站点甲",
                "entry_url": "http://127.0.0.1:4999/app/",
                "login_mode": "none",
            },
            {
                "id": "site-b",
                "name": "站点乙",
                "entry_url": "https://bob.example/",
                "login_mode": "manual",
            },
        ],
        "total": 2,
    }
    assert "4998" not in listed.text
    bob_listed = await bob.get("/api/v1/browser-targets")
    assert bob_listed.json() == listed.json()

    body = {
        "url": "https://bob.example/private",
        "goal": "查看站点乙",
        "authorized_origins": ["https://bob.example"],
        "budget": {"max_steps": 3, "max_model_calls": 2, "max_duration_ms": 30_000},
    }
    explicit = await alice.post(
        "/api/v1/exploration-requests",
        json={**body, "target_id": "site-b"},
        headers={"Idempotency-Key": "target-selection-001"},
    )
    assert explicit.status_code == 201, explicit.text
    assert explicit.json()["target_id"] == "site-b"

    unknown_target = await bob.post(
        "/api/v1/exploration-requests",
        json={**body, "target_id": "missing"},
        headers={"Idempotency-Key": "target-selection-002"},
    )
    assert unknown_target.status_code == 422, unknown_target.text
    assert unknown_target.json()["code"] == "TARGET_NOT_CONFIGURED"

    outside_entry = await alice.post(
        "/api/v1/exploration-requests",
        json={
            **body,
            "url": "http://127.0.0.1:4999/other",
            "authorized_origins": ["http://127.0.0.1:4999"],
            "target_id": "site-a",
        },
        headers={"Idempotency-Key": "target-selection-003"},
    )
    assert outside_entry.status_code == 422, outside_entry.text
    assert outside_entry.json()["code"] == "TARGET_URL_INVALID"

    broadened = await alice.post(
        "/api/v1/exploration-requests",
        json={
            **body,
            "url": "http://127.0.0.1:4999/app/visible",
            "authorized_origins": ["http://127.0.0.1:4999", "https://evil.example"],
            "target_id": "site-a",
        },
        headers={"Idempotency-Key": "target-selection-004"},
    )
    assert broadened.status_code == 422, broadened.text
    assert broadened.json()["code"] == "TARGET_URL_INVALID"

    valid = await alice.post(
        "/api/v1/exploration-requests",
        json={
            **body,
            "url": "http://127.0.0.1:4999/app/visible?tab=1",
            "authorized_origins": ["http://127.0.0.1:4999"],
            "target_id": "site-a",
        },
        headers={"Idempotency-Key": "target-selection-005"},
    )
    assert valid.status_code == 201, valid.text
    assert valid.json()["target_id"] == "site-a"
    inferred = await bob.post(
        "/api/v1/exploration-requests",
        json={
            **body,
            "url": "http://127.0.0.1:4999/app/visible",
            "authorized_origins": ["http://127.0.0.1:4999"],
        },
        headers={"Idempotency-Key": "target-selection-006"},
    )
    assert inferred.status_code == 201, inferred.text
    assert inferred.json()["target_id"] == "site-a"


REQUEST_BODY = {
    "url": "https://example.org/systems",
    "goal": "找到系统列表入口",
    "authorized_origins": ["https://example.org"],
    "budget": {"max_steps": 6, "max_model_calls": 4, "max_duration_ms": 60_000},
}


def _exploration_body(request: dict, note: str = "步骤") -> dict:
    return {
        "url": request["url"],
        "goal": request["goal"],
        "stop_reason": "GOAL_REACHED",
        "steps": [
            {
                "source": "ui",
                "step": 1,
                "object": "systems",
                "observed_at_ms": 1760000001000,
                "facts": {"action": "open", "note": note},
                "attachment_ref": None,
                "missing_reason": None,
            }
        ],
        "missing_evidence": [],
    }


async def test_shared_records_without_owner_isolation(
    anonymous_client: AsyncClient, client_factory, tmp_path: Path
) -> None:
    create_user(tmp_path, "alice", "alice-password-1", "usr_alice")
    create_user(tmp_path, "bob", "bob-password-1", "usr_bob")
    alice = await _login(client_factory, "alice", "alice-password-1")
    bob = await _login(client_factory, "bob", "bob-password-1")

    created = await alice.post(
        "/api/v1/exploration-requests",
        json=REQUEST_BODY,
        headers={"Idempotency-Key": "shared-request-key-1"},
    )
    assert created.status_code == 201, created.text
    request = created.json()

    linked = await seed_history_sample(
        exploration_id="exp_shared_linked01",
        request_id=request["id"],
        url=request["url"],
        goal=request["goal"],
        stop_reason="GOAL_REACHED",
        steps=_exploration_body(request)["steps"],
        missing_evidence=[],
    )
    exploration = {"id": linked["exploration_id"]}
    review = await alice.post(
        f"/api/v1/explorations/{exploration['id']}/reviews",
        json={"decision": "CONFIRMED", "reason": "已核对页面标题"},
        headers={"Idempotency-Key": "shared-review-key-1"},
    )
    assert review.status_code == 201, review.text
    review_data = review.json()
    source = {"exploration_id": exploration["id"], "review_id": review_data["id"]}
    draft_content = {
        "suiteId": "owner-draft",
        "name": "",
        "goal": "",
        "caseId": "",
        "caseName": "",
        "binding": "",
        "rows": [],
        "sources": [],
        "checks": [],
    }
    draft = await alice.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "discovery",
            "target_suite_id": "owner-draft",
            "base_version": 0,
            "source": source,
            "content": draft_content,
        },
    )
    assert draft.status_code == 201, draft.text
    draft_id = draft.json()["id"]

    unlinked = await seed_history_sample(
        exploration_id="exp_shared_unlinked01",
        url=request["url"],
        goal=request["goal"],
        stop_reason="GOAL_REACHED",
        steps=_exploration_body(request, "独立结果")["steps"],
        missing_evidence=[],
        owner_user_id="usr_alice",
    )
    unlinked_id = unlinked["exploration_id"]
    assert (await bob.get(f"/api/v1/explorations/{unlinked_id}")).status_code == 200

    # 任何登录账号都可以读取与复核已有资源。
    assert (await alice.get(f"/api/v1/exploration-requests/{request['id']}")).status_code == 200
    assert (await alice.get(f"/api/v1/explorations/{exploration['id']}")).status_code == 200
    assert (await alice.get(f"/api/v1/suite-drafts/{draft_id}")).status_code == 200
    assert (await alice.get("/api/v1/exploration-requests")).json()["total"] == 1
    assert (await alice.get("/api/v1/explorations")).json()["total"] == 2
    assert (await alice.get("/api/v1/suite-drafts")).json()["total"] == 1

    assert (await bob.get(f"/api/v1/exploration-requests/{request['id']}")).status_code == 200
    assert (await bob.get("/api/v1/exploration-requests")).json()["total"] == 1
    assert (await bob.get(f"/api/v1/explorations/{exploration['id']}")).status_code == 200
    assert (await bob.get("/api/v1/explorations")).json()["total"] == 2
    assert (await bob.get(f"/api/v1/suite-drafts/{draft_id}")).status_code == 200
    assert (await bob.get("/api/v1/suite-drafts")).json()["total"] == 1

    # 相同幂等键与相同载荷返回已有记录；不同载荷仍冲突。
    same_key_request = await bob.post(
        "/api/v1/exploration-requests",
        json=REQUEST_BODY,
        headers={"Idempotency-Key": "shared-request-key-1"},
    )
    assert same_key_request.status_code == 201, same_key_request.text
    assert same_key_request.json()["id"] == request["id"]
    conflict_request = await bob.post(
        "/api/v1/exploration-requests",
        json={**REQUEST_BODY, "goal": "不同的目标"},
        headers={"Idempotency-Key": "shared-request-key-1"},
    )
    assert conflict_request.status_code == 409, conflict_request.text
    assert conflict_request.json()["code"] == "IDEMPOTENCY_CONFLICT"
    # 其他账号可以继续复核同一资源并基于同一来源创建草稿。
    bob_review = await bob.post(
        f"/api/v1/explorations/{exploration['id']}/reviews",
        json={"decision": "CONFIRMED", "reason": "跨账号复核"},
        headers={"Idempotency-Key": "shared-review-key-2"},
    )
    assert bob_review.status_code == 201, bob_review.text
    bob_draft = await bob.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "discovery",
            "target_suite_id": "owner-draft",
            "base_version": 0,
            "source": source,
            "content": {**draft_content, "suiteId": "bob-draft"},
        },
    )
    assert bob_draft.status_code == 201, bob_draft.text
    assert (await bob.get("/api/v1/suite-drafts")).json()["total"] == 2

    # 无主历史记录同样可读写。
    await seed_history_sample(
        exploration_id="exp_legacy001",
        url=request["url"],
        goal=request["goal"],
        stop_reason="GOAL_REACHED",
        steps=_exploration_body(request)["steps"],
        missing_evidence=[],
        owner_user_id=None,
    )
    assert (await alice.get("/api/v1/explorations/exp_legacy001")).status_code == 200
    assert (await bob.get("/api/v1/explorations/exp_legacy001")).status_code == 200
    assert (await bob.get("/api/v1/explorations")).json()["total"] == 3
    legacy_review = await bob.post(
        "/api/v1/explorations/exp_legacy001/reviews",
        json={"decision": "NEEDS_EVIDENCE", "reason": "补充证据"},
        headers={"Idempotency-Key": "legacy-review-key-1"},
    )
    assert legacy_review.status_code == 201, legacy_review.text

    # 旧团队目录对已登录团队成员可读。
    created_system = await alice.post(
        "/api/v1/systems",
        json={"id": "team-system", "name": "团队系统", "description": ""},
    )
    assert created_system.status_code == 201, created_system.text
    assert (await bob.get("/api/v1/systems/team-system")).status_code == 200
    assert (await bob.get("/api/v1/systems")).json()["total"] == 1


async def test_identity_boundaries(
    anonymous_client: AsyncClient, client_factory, tmp_path: Path, monkeypatch
) -> None:
    create_user(tmp_path, "alice", "alice-password-1", "usr_alice")

    # 存活检查保持公开；受保护接口拒绝匿名访问且不泄露内部细节。
    assert (await anonymous_client.get("/api/health")).status_code == 200
    anonymous = await anonymous_client.get("/api/v1/systems")
    assert anonymous.status_code == 401, anonymous.text
    assert anonymous.json()["code"] == "UNAUTHENTICATED"
    anonymous_targets = await anonymous_client.get("/api/v1/browser-targets")
    assert anonymous_targets.status_code == 401, anonymous_targets.text

    # Cookie 会话的修改请求必须来自允许来源并携带防伪令牌。
    web = await _login(client_factory, "alice", "alice-password-1")
    csrf = web.headers["X-CSRF-Token"]
    body = {
        "url": "https://example.org/systems",
        "goal": "核对",
        "authorized_origins": ["https://example.org"],
        "budget": {"max_steps": 2, "max_model_calls": 1, "max_duration_ms": 10_000},
    }
    no_csrf = await web.post(
        "/api/v1/exploration-requests",
        json=body,
        headers={"Idempotency-Key": "csrf-missing-1", "X-CSRF-Token": ""},
    )
    assert no_csrf.status_code == 403, no_csrf.text
    bad_origin = await web.post(
        "/api/v1/exploration-requests",
        json=body,
        headers={
            "Idempotency-Key": "csrf-origin-1",
            "Origin": "https://evil.example",
            "X-CSRF-Token": csrf,
        },
    )
    assert bad_origin.status_code == 403, bad_origin.text
    ok = await web.post(
        "/api/v1/exploration-requests",
        json=body,
        headers={"Idempotency-Key": "csrf-valid-1"},
    )
    assert ok.status_code == 201, ok.text

    # 项目侧 CLI 使用服务端签发的受限身份，通过 Authorization 头调用。
    cli = await anonymous_client.post(
        "/api/v1/session",
        json={"username": "alice", "password": "alice-password-1", "client": "cli"},
    )
    assert cli.status_code == 200, cli.text
    assert cli.headers.get("set-cookie") is None
    token = cli.json()["token"]
    assert token and cli.json()["csrf_token"] is None
    bearer = await anonymous_client.get(
        "/api/v1/session", headers={"Authorization": f"Bearer {token}"}
    )
    assert bearer.status_code == 200, bearer.text
    assert bearer.json()["user"] == {
        "id": "usr_alice",
        "username": "alice",
        "is_admin": False,
    }
    cli_post = await anonymous_client.post(
        "/api/v1/exploration-requests",
        json=body,
        headers={"Idempotency-Key": "cli-token-1", "Authorization": f"Bearer {token}"},
    )
    assert cli_post.status_code == 201, cli_post.text
    assert (
        await anonymous_client.get("/api/v1/session", headers={"Authorization": "Bearer invalid"})
    ).status_code == 401

    # 会话会过期。
    monkeypatch.setattr(settings, "session_ttl_ms", 40)
    expiring = await _login(client_factory, "alice", "alice-password-1")
    import asyncio

    await asyncio.sleep(0.06)
    expired = await expiring.get("/api/v1/session")
    assert expired.status_code == 401, expired.text

    # 密码文件权限过宽时拒绝创建账号。
    import tempfile

    with tempfile.TemporaryDirectory() as directory:
        from pathlib import Path

        loose = Path(directory) / "loose.txt"
        loose.write_text("another-password\n", encoding="utf-8")
        loose.chmod(0o644)
        result = run_admin_cli("create-user", "--username", "carol", "--password-file", str(loose))
        assert result.returncode != 0
        assert "another-password" not in result.stdout + result.stderr

    # 启用服务端浏览器时必须启用身份校验并配置站点。
    from test_lens.main import validate_runtime_configuration

    monkeypatch.setattr(settings, "hosted_browser_enabled", True)
    monkeypatch.setattr(settings, "test_lens_isolated_test_mode", True)
    import pytest

    with pytest.raises(RuntimeError):
        validate_runtime_configuration()
    monkeypatch.setattr(settings, "test_lens_isolated_test_mode", False)
    monkeypatch.setattr(settings, "browser_targets", "")
    with pytest.raises(RuntimeError):
        validate_runtime_configuration()
    monkeypatch.setattr(
        settings,
        "browser_targets",
        json.dumps(
            [
                {
                    "id": "site-a",
                    "name": "站点甲",
                    "entry_url": "https://example.org/",
                }
            ]
        ),
    )
    validate_runtime_configuration()


async def test_cli_token_file(anonymous_client: AsyncClient, tmp_path: Path) -> None:
    create_user(tmp_path, "alice", "alice-password-1", "usr_alice")
    token_file = tmp_path / "alice-cli-token"
    result = run_admin_cli(
        "issue-cli-token", "--username", "alice", "--output-file", str(token_file)
    )
    assert result.returncode == 0, result.stderr or result.stdout
    token = token_file.read_text(encoding="utf-8").strip()
    assert len(token) >= 32
    assert token not in result.stdout
    assert token not in result.stderr
    assert stat.S_IMODE(token_file.stat().st_mode) == 0o600
    response = await anonymous_client.get(
        "/api/v1/session", headers={"Authorization": f"Bearer {token}"}
    )
    assert response.status_code == 200, response.text
    assert response.json()["user"]["id"] == "usr_alice"

    loose = tmp_path / "loose-token"
    loose.write_text("old", encoding="utf-8")
    loose.chmod(0o644)
    refused = run_admin_cli("issue-cli-token", "--username", "alice", "--output-file", str(loose))
    assert refused.returncode != 0
    assert loose.read_text(encoding="utf-8") == "old"


def test_hosted_login_policy_omits_optional_workspace() -> None:
    from test_lens.identity.targets import parse_targets

    targets = parse_targets(
        json.dumps(
            [
                {
                    "id": "site-a",
                    "name": "站点甲",
                    "entry_url": "https://example.org/",
                    "login_mode": "manual",
                    "login": {
                        "page_paths": ["/login"],
                        "allowed_requests": [{"method": "POST", "path": "/login"}],
                        "identity": {"account_selector": "#account", "account": "alice"},
                    },
                }
            ]
        )
    )
    login = targets[0].hosted_policy()["login"]
    assert isinstance(login, dict)
    assert login.get("identity") == {"account_selector": "#account", "account": "alice"}


def test_hosted_auto_login_config_and_credentials() -> None:
    import pytest

    from test_lens.identity.credentials import (
        LoginCredentialError,
        parse_login_credentials,
        resolve_login_credential,
    )
    from test_lens.identity.targets import parse_targets

    target = {
        "id": "site-auto",
        "name": "自动登录站点",
        "entry_url": "https://example.org/",
        "allowed_origins": ["https://example.org"],
        "login_mode": "auto",
        "login": {
            "page_paths": ["/login"],
            "allowed_requests": [{"method": "POST", "path": "/login"}],
            "identity": {"account_selector": "#account", "account": "alice"},
            "auto": {
                "credential_ref": "alice",
                "username_selector": "#username",
                "password_selector": "#password",
                "submit_selector": "#submit",
                "success_path": "/app",
                "timeout_ms": 5000,
            },
        },
    }
    parsed = parse_targets(json.dumps([target]))[0]
    assert parsed.login_mode == "auto"
    policy = parsed.hosted_policy()
    login = policy["login"]
    assert isinstance(login, dict)
    assert login["auto"] == {
        "credential_ref": "alice",
        "username_selector": "#username",
        "password_selector": "#password",
        "submit_selector": "#submit",
        "success_path": "/app",
        "timeout_ms": 5000,
    }
    assert "alice-password-1" not in json.dumps(parsed.hosted_policy())

    missing_auto = {**target, "login": {**target["login"], "auto": None}}
    with pytest.raises(ValueError, match="login.auto"):
        parse_targets(json.dumps([missing_auto]))
    missing_requests = {
        **target,
        "login": {**target["login"], "allowed_requests": []},
    }
    with pytest.raises(ValueError, match="allowed_requests"):
        parse_targets(json.dumps([missing_requests]))
    manual_with_auto = {**target, "login_mode": "manual"}
    with pytest.raises(ValueError, match="login_mode=auto"):
        parse_targets(json.dumps([manual_with_auto]))

    credentials = parse_login_credentials(
        json.dumps({"alice": {"username": "alice", "password": "alice-password-1"}})
    )
    assert credentials["alice"].username == "alice"
    assert credentials["alice"].password == "alice-password-1"
    assert parse_login_credentials("") == {}
    for bad in ["{", "[]", '{"alice":{"username":"","password":"x"}}', '{"../x":{}}']:
        with pytest.raises(LoginCredentialError) as exc:
            parse_login_credentials(bad)
        assert exc.value.code == "LOGIN_CREDENTIALS_INVALID"

    from test_lens.config import settings

    original = settings.browser_login_credentials
    try:
        settings.browser_login_credentials = ""
        with pytest.raises(LoginCredentialError) as exc:
            resolve_login_credential("alice")
        assert exc.value.code == "LOGIN_CREDENTIALS_MISSING"
    finally:
        settings.browser_login_credentials = original


def test_hosted_site_reset_cleanup_config() -> None:
    import pytest

    from test_lens.identity.targets import TargetConfigError, parse_targets

    base = {
        "id": "site-a",
        "name": "站点甲",
        "entry_url": "https://example.org/",
        "allowed_origins": ["https://example.org"],
        "login_mode": "none",
    }

    def parse(**overrides: object):
        return parse_targets(json.dumps([{**base, **overrides}]))[0]

    plain = parse()
    assert "reset_url" not in plain.hosted_policy()
    assert "cleanup_url" not in plain.hosted_policy()

    target = parse(
        reset_url="https://example.org/reset",
        cleanup_url="https://example.org/cleanup",
    )
    assert target.reset_url == "https://example.org/reset"
    assert target.cleanup_url == "https://example.org/cleanup"
    policy = target.hosted_policy()
    assert policy["reset_url"] == "https://example.org/reset"
    assert policy["cleanup_url"] == "https://example.org/cleanup"
    assert target.policy_version() != plain.policy_version()
    assert (
        target.policy_version()
        != parse(
            reset_url="https://example.org/reset-v2",
            cleanup_url="https://example.org/cleanup",
        ).policy_version()
    )

    for invalid in [
        {"reset_url": "https://example.org/reset"},
        {"cleanup_url": "https://example.org/cleanup"},
        {
            "reset_url": "ftp://example.org/reset",
            "cleanup_url": "https://example.org/cleanup",
        },
        {
            "reset_url": "https://user:pass@example.org/reset",
            "cleanup_url": "https://example.org/cleanup",
        },
        {
            "reset_url": "https://outside.test/reset",
            "cleanup_url": "https://example.org/cleanup",
        },
        {
            "reset_url": "https://example.org/reset",
            "cleanup_url": "https://outside.test/cleanup",
        },
    ]:
        with pytest.raises(TargetConfigError):
            parse(**invalid)
