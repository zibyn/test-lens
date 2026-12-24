"""Sensitive-field encryption primitives (AES-256-GCM)."""

from __future__ import annotations

import base64
import binascii
import os

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from test_lens.config import settings

_PREFIX = "v1:"
_NONCE_BYTES = 12
_TAG_BYTES = 16


class SecretBoxError(ValueError):
    pass


def _key() -> bytes:
    raw = settings.app_encryption_key
    if not raw:
        raise SecretBoxError("加密密钥未配置")
    padded = raw + "=" * (-len(raw) % 4)
    try:
        key = base64.b64decode(padded.encode("ascii"), altchars=b"-_", validate=True)
    except (UnicodeEncodeError, binascii.Error, ValueError):
        raise SecretBoxError("加密密钥无效") from None
    if len(key) != 32:
        raise SecretBoxError("加密密钥无效")
    return key


def encrypt_secret(plaintext: str) -> str:
    nonce = os.urandom(_NONCE_BYTES)
    ciphertext = AESGCM(_key()).encrypt(nonce, plaintext.encode("utf-8"), None)
    return _PREFIX + base64.urlsafe_b64encode(nonce + ciphertext).decode("ascii")


def decrypt_secret(token: str) -> str:
    if not isinstance(token, str) or not token.startswith(_PREFIX):
        raise SecretBoxError("密文格式无效")
    encoded = token[len(_PREFIX) :]
    try:
        raw = base64.b64decode(
            (encoded + "=" * (-len(encoded) % 4)).encode("ascii"),
            altchars=b"-_",
            validate=True,
        )
    except (UnicodeEncodeError, binascii.Error, ValueError):
        raise SecretBoxError("密文格式无效") from None
    if len(raw) < _NONCE_BYTES + _TAG_BYTES:
        raise SecretBoxError("密文格式无效")
    try:
        plaintext = AESGCM(_key()).decrypt(raw[:_NONCE_BYTES], raw[_NONCE_BYTES:], None)
    except InvalidTag:
        raise SecretBoxError("密文校验失败") from None
    try:
        return plaintext.decode("utf-8")
    except UnicodeDecodeError:
        raise SecretBoxError("密文内容无效") from None
