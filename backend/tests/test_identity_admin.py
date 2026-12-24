import os
import stat
import subprocess
import sys
from pathlib import Path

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


def create_user_cli(
    tmp_path: Path,
    username: str,
    password: str,
    *,
    admin: bool = False,
    user_id: str | None = None,
) -> subprocess.CompletedProcess[str]:
    password_file = _write_password_file(tmp_path, password)
    args = ["create-user", "--username", username, "--password-file", str(password_file)]
    if admin:
        args.append("--admin")
    if user_id is not None:
        args.extend(["--id", user_id])
    return run_admin_cli(*args)


def cookie_value(response) -> str:
    header = response.headers.get("set-cookie", "")
    return header.split(";", 1)[0]


async def test_cli_create_admin_and_session_flag(
    anonymous_client: AsyncClient, tmp_path: Path
) -> None:
    admin_result = create_user_cli(
        tmp_path, "root", "root-password-1", admin=True, user_id="usr_root"
    )
    assert admin_result.returncode == 0, admin_result.stderr or admin_result.stdout
    assert "usr_root" in admin_result.stdout
    assert "root-password-1" not in admin_result.stdout + admin_result.stderr

    normal_result = create_user_cli(tmp_path, "alice", "alice-password-1", user_id="usr_alice")
    assert normal_result.returncode == 0, normal_result.stderr or normal_result.stdout

    admin_login = await anonymous_client.post(
        "/api/v1/session", json={"username": "root", "password": "root-password-1"}
    )
    assert admin_login.status_code == 200, admin_login.text
    assert admin_login.json()["user"] == {
        "id": "usr_root",
        "username": "root",
        "is_admin": True,
    }
    assert "root-password-1" not in admin_login.text

    alice_login = await anonymous_client.post(
        "/api/v1/session", json={"username": "alice", "password": "alice-password-1"}
    )
    assert alice_login.status_code == 200, alice_login.text
    assert alice_login.json()["user"] == {
        "id": "usr_alice",
        "username": "alice",
        "is_admin": False,
    }


async def test_session_reports_is_admin_for_web_cli_and_isolated(
    anonymous_client: AsyncClient, client_factory, tmp_path: Path, monkeypatch
) -> None:
    admin_result = create_user_cli(
        tmp_path, "root", "root-password-1", admin=True, user_id="usr_root"
    )
    assert admin_result.returncode == 0, admin_result.stderr or admin_result.stdout
    normal_result = create_user_cli(tmp_path, "alice", "alice-password-1", user_id="usr_alice")
    assert normal_result.returncode == 0, normal_result.stderr or normal_result.stdout

    web_admin = client_factory()
    login = await web_admin.post(
        "/api/v1/session", json={"username": "root", "password": "root-password-1"}
    )
    assert login.status_code == 200, login.text
    current = await web_admin.get("/api/v1/session")
    assert current.status_code == 200, current.text
    assert current.json()["user"] == {
        "id": "usr_root",
        "username": "root",
        "is_admin": True,
    }

    web_user = client_factory()
    user_login = await web_user.post(
        "/api/v1/session", json={"username": "alice", "password": "alice-password-1"}
    )
    assert user_login.status_code == 200, user_login.text
    user_current = await web_user.get("/api/v1/session")
    assert user_current.status_code == 200, user_current.text
    assert user_current.json()["user"] == {
        "id": "usr_alice",
        "username": "alice",
        "is_admin": False,
    }

    cli_admin = await anonymous_client.post(
        "/api/v1/session",
        json={"username": "root", "password": "root-password-1", "client": "cli"},
    )
    assert cli_admin.status_code == 200, cli_admin.text
    cli_admin_token = cli_admin.json()["token"]
    assert cli_admin.json()["user"]["is_admin"] is True
    cli_admin_current = await anonymous_client.get(
        "/api/v1/session", headers={"Authorization": f"Bearer {cli_admin_token}"}
    )
    assert cli_admin_current.status_code == 200, cli_admin_current.text
    assert cli_admin_current.json()["user"] == {
        "id": "usr_root",
        "username": "root",
        "is_admin": True,
    }

    cli_user = await anonymous_client.post(
        "/api/v1/session",
        json={"username": "alice", "password": "alice-password-1", "client": "cli"},
    )
    assert cli_user.status_code == 200, cli_user.text
    assert cli_user.json()["user"]["is_admin"] is False
    cli_user_current = await anonymous_client.get(
        "/api/v1/session",
        headers={"Authorization": f"Bearer {cli_user.json()['token']}"},
    )
    assert cli_user_current.status_code == 200, cli_user_current.text
    assert cli_user_current.json()["user"]["is_admin"] is False

    monkeypatch.setattr(settings, "test_lens_isolated_test_mode", True)
    isolated = await anonymous_client.get("/api/v1/session")
    assert isolated.status_code == 200, isolated.text
    assert isolated.json()["user"] == {
        "id": "usr_isolated",
        "username": "isolated",
        "is_admin": True,
    }


async def test_cli_grant_and_revoke_admin(client_factory, tmp_path: Path) -> None:
    create = create_user_cli(tmp_path, "alice", "alice-password-1", user_id="usr_alice")
    assert create.returncode == 0, create.stderr or create.stdout

    http = client_factory()
    login = await http.post(
        "/api/v1/session", json={"username": "alice", "password": "alice-password-1"}
    )
    assert login.status_code == 200, login.text
    http.headers["X-CSRF-Token"] = login.json()["csrf_token"]
    before = await http.get("/api/v1/session")
    assert before.json()["user"]["is_admin"] is False

    granted = run_admin_cli("grant-admin", "--username", "alice")
    assert granted.returncode == 0, granted.stderr or granted.stdout
    assert "usr_alice" in granted.stdout
    assert "alice-password-1" not in granted.stdout + granted.stderr
    after_grant = await http.get("/api/v1/session")
    assert after_grant.status_code == 200, after_grant.text
    assert after_grant.json()["user"]["is_admin"] is True
    granted_write = await http.post(
        "/api/v1/browser-login-credentials",
        json={"id": "alice_site", "username": "alice@example.com", "password": "site-password-1"},
    )
    assert granted_write.status_code == 201, granted_write.text

    revoked = run_admin_cli("revoke-admin", "--username", "alice")
    assert revoked.returncode == 0, revoked.stderr or revoked.stdout
    assert "usr_alice" in revoked.stdout
    assert "alice-password-1" not in revoked.stdout + revoked.stderr
    after_revoke = await http.get("/api/v1/session")
    assert after_revoke.status_code == 200, after_revoke.text
    assert after_revoke.json()["user"]["is_admin"] is False
    denied_write = await http.post(
        "/api/v1/browser-login-credentials",
        json={"id": "bob_site", "username": "bob@example.com", "password": "site-password-2"},
    )
    assert denied_write.status_code == 403, denied_write.text
    assert denied_write.json()["code"] == "FORBIDDEN"
    assert denied_write.json()["message"] == "需要管理员权限"

    unknown_grant = run_admin_cli("grant-admin", "--username", "ghost")
    assert unknown_grant.returncode != 0
    assert "用户不存在" in unknown_grant.stderr
    unknown_revoke = run_admin_cli("revoke-admin", "--username", "ghost")
    assert unknown_revoke.returncode != 0
    assert "用户不存在" in unknown_revoke.stderr


def _admin_probe_app():
    from typing import Annotated

    from fastapi import Depends, FastAPI

    from test_lens.api.common import register_exception_handlers
    from test_lens.identity import auth
    from test_lens.identity.principal import Principal

    probe = FastAPI()
    register_exception_handlers(probe)

    @probe.get("/admin-probe")
    async def admin_probe(
        principal: Annotated[Principal, Depends(auth.require_admin)],
    ) -> dict:
        return {"user_id": principal.user_id, "is_admin": principal.is_admin}

    return probe


async def test_require_admin_dependency(
    anonymous_client: AsyncClient, client_factory, tmp_path: Path, monkeypatch
) -> None:
    from httpx import ASGITransport

    admin_result = create_user_cli(
        tmp_path, "root", "root-password-1", admin=True, user_id="usr_root"
    )
    assert admin_result.returncode == 0, admin_result.stderr or admin_result.stdout
    normal_result = create_user_cli(tmp_path, "alice", "alice-password-1", user_id="usr_alice")
    assert normal_result.returncode == 0, normal_result.stderr or normal_result.stdout

    root_web = client_factory()
    root_login = await root_web.post(
        "/api/v1/session", json={"username": "root", "password": "root-password-1"}
    )
    assert root_login.status_code == 200, root_login.text
    root_cookie = cookie_value(root_login)

    alice_web = client_factory()
    alice_login = await alice_web.post(
        "/api/v1/session", json={"username": "alice", "password": "alice-password-1"}
    )
    assert alice_login.status_code == 200, alice_login.text
    alice_cookie = cookie_value(alice_login)

    root_cli = await anonymous_client.post(
        "/api/v1/session",
        json={"username": "root", "password": "root-password-1", "client": "cli"},
    )
    alice_cli = await anonymous_client.post(
        "/api/v1/session",
        json={"username": "alice", "password": "alice-password-1", "client": "cli"},
    )

    async with AsyncClient(
        transport=ASGITransport(app=_admin_probe_app()), base_url="https://test"
    ) as probe:
        allowed = await probe.get("/admin-probe", headers={"Cookie": root_cookie})
        assert allowed.status_code == 200, allowed.text
        assert allowed.json() == {"user_id": "usr_root", "is_admin": True}

        denied = await probe.get("/admin-probe", headers={"Cookie": alice_cookie})
        assert denied.status_code == 403, denied.text
        assert denied.json()["code"] == "FORBIDDEN"
        assert denied.json()["message"] == "需要管理员权限"

        allowed_cli = await probe.get(
            "/admin-probe", headers={"Authorization": f"Bearer {root_cli.json()['token']}"}
        )
        assert allowed_cli.status_code == 200, allowed_cli.text
        denied_cli = await probe.get(
            "/admin-probe", headers={"Authorization": f"Bearer {alice_cli.json()['token']}"}
        )
        assert denied_cli.status_code == 403, denied_cli.text
        assert denied_cli.json()["code"] == "FORBIDDEN"

        anonymous = await probe.get("/admin-probe")
        assert anonymous.status_code == 401, anonymous.text
        assert anonymous.json()["code"] == "UNAUTHENTICATED"

        monkeypatch.setattr(settings, "test_lens_isolated_test_mode", True)
        isolated = await probe.get("/admin-probe")
        assert isolated.status_code == 200, isolated.text
        assert isolated.json() == {"user_id": "usr_isolated", "is_admin": True}
