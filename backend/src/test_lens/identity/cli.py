"""Deployment-side account administration command."""

from __future__ import annotations

import argparse
import asyncio
import getpass
import os
import stat
import sys
from pathlib import Path

from test_lens.identity import service


class CliError(Exception):
    pass


def _read_password_file(path_text: str) -> str:
    path = Path(path_text)
    if path.is_symlink():
        raise CliError("密码文件不能是符号链接")
    try:
        info = path.stat()
    except OSError as exc:
        raise CliError("无法读取密码文件") from exc
    if not stat.S_ISREG(info.st_mode):
        raise CliError("密码文件必须是普通文件")
    if info.st_mode & (stat.S_IRWXG | stat.S_IRWXO):
        raise CliError("密码文件权限过宽，请设置为仅所有者可读写 (chmod 600)")
    try:
        password = path.read_text(encoding="utf-8").rstrip("\r\n")
    except OSError as exc:
        raise CliError("无法读取密码文件") from exc
    if not password:
        raise CliError("密码不能为空")
    return password


def read_password(password_file: str | None) -> str:
    if password_file is not None:
        return _read_password_file(password_file)
    first = getpass.getpass("密码：")
    if not first:
        raise CliError("密码不能为空")
    second = getpass.getpass("再次输入密码：")
    if first != second:
        raise CliError("两次输入的密码不一致")
    return first


def _write_protected_token(path_text: str, token: str) -> None:
    path = Path(path_text)
    if path.is_symlink():
        raise CliError("令牌输出文件不能是符号链接")
    exists = path.exists()
    if exists:
        info = path.stat()
        if not stat.S_ISREG(info.st_mode):
            raise CliError("令牌输出文件必须是普通文件")
        if info.st_mode & (stat.S_IRWXG | stat.S_IRWXO):
            raise CliError("令牌输出文件权限过宽，请设置为仅所有者可读写 (chmod 600)")
        flags = os.O_WRONLY | os.O_TRUNC
    else:
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    try:
        fd = os.open(path, flags, 0o600)
    except OSError as exc:
        raise CliError("无法写入令牌文件") from exc
    try:
        os.fchmod(fd, 0o600)
        os.write(fd, (token + "\n").encode("utf-8"))
    except OSError as exc:
        raise CliError("无法写入令牌文件") from exc
    finally:
        os.close(fd)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="test-lens-admin", description="见微个人账号管理")
    sub = parser.add_subparsers(dest="command", required=True)

    create = sub.add_parser("create-user", help="创建个人账号")
    create.add_argument("--username", required=True)
    create.add_argument("--id", dest="user_id", default=None)
    create.add_argument("--password-file", default=None)
    create.add_argument("--admin", action="store_true")

    disable = sub.add_parser("disable-user", help="禁用账号并撤销全部会话")
    disable.add_argument("--username", required=True)

    reset = sub.add_parser("reset-password", help="重置密码并撤销全部会话")
    reset.add_argument("--username", required=True)
    reset.add_argument("--password-file", default=None)

    grant = sub.add_parser("grant-admin", help="授予账号管理员权限")
    grant.add_argument("--username", required=True)

    revoke = sub.add_parser("revoke-admin", help="撤销账号管理员权限")
    revoke.add_argument("--username", required=True)

    issue = sub.add_parser("issue-cli-token", help="签发受限 CLI 令牌并写入受保护文件")
    issue.add_argument("--username", required=True)
    issue.add_argument("--output-file", required=True)
    return parser


async def _run(args: argparse.Namespace) -> str:
    if args.command == "create-user":
        password = read_password(args.password_file)
        user = await service.create_user(args.username, password, args.user_id, is_admin=args.admin)
        role = "admin user" if user.is_admin else "user"
        return f"created {role} {user.id} ({user.username})"
    if args.command == "disable-user":
        user = await service.set_user_disabled(args.username, True)
        return f"disabled user {user.id} ({user.username})"
    if args.command == "reset-password":
        password = read_password(args.password_file)
        user = await service.reset_password(args.username, password)
        return f"reset password for {user.id} ({user.username})"
    if args.command == "grant-admin":
        user = await service.set_user_admin(args.username, True)
        return f"granted admin to {user.id} ({user.username})"
    if args.command == "revoke-admin":
        user = await service.set_user_admin(args.username, False)
        return f"revoked admin from {user.id} ({user.username})"
    if args.command == "issue-cli-token":
        user, token = await service.issue_cli_token(args.username)
        _write_protected_token(args.output_file, token)
        return f"wrote CLI token for {user.id} ({user.username}) to {args.output_file}"
    raise CliError("未知命令")


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        message = asyncio.run(_run(args))
    except (CliError, ValueError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 1
    print(message)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
