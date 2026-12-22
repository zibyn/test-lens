"""RustFS（S3 兼容）对象存储封装。

boto3 是同步 SDK，涉及网络的调用通过 asyncio.to_thread 放进线程执行。
"""

import asyncio
import base64
import binascii
import hashlib
import json
from functools import lru_cache
from typing import Any

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

from test_lens.config import settings

_NOT_FOUND_CODES = {"404", "NoSuchBucket", "NotFound"}

EVIDENCE_MEDIA_TYPES = frozenset({"image/png", "image/jpeg"})
MAX_EVIDENCE_BYTES = 5 * 1024 * 1024
_PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
_JPEG_MAGIC = b"\xff\xd8\xff"


def _make_client(endpoint_url: str):
    return boto3.client(
        "s3",
        endpoint_url=endpoint_url,
        region_name=settings.s3_region,
        aws_access_key_id=settings.s3_access_key_id,
        aws_secret_access_key=settings.s3_secret_access_key,
        config=Config(
            signature_version="s3v4",
            s3={"addressing_style": "path"},
            connect_timeout=3,
            read_timeout=10,
            retries={"max_attempts": 2, "mode": "standard"},
        ),
    )


@lru_cache
def _client():
    return _make_client(settings.s3_endpoint)


@lru_cache
def _public_client():
    # 预签名 URL 的 host 参与签名，浏览器可达的地址必须用它自己来签
    return _make_client(settings.s3_public_endpoint)


def _is_not_found(exc: ClientError) -> bool:
    return str(exc.response.get("Error", {}).get("Code", "")) in _NOT_FOUND_CODES


def _bucket_exists() -> bool:
    try:
        _client().head_bucket(Bucket=settings.s3_bucket)
    except ClientError as exc:
        if _is_not_found(exc):
            return False
        raise
    return True


def _create_bucket() -> None:
    _client().create_bucket(Bucket=settings.s3_bucket)


async def ensure_bucket(retries: int = 15, delay: float = 1.0) -> None:
    """确保 bucket 存在；RustFS 容器启动慢时重试等待它就绪。"""
    for attempt in range(1, retries + 1):
        try:
            if not await asyncio.to_thread(_bucket_exists):
                await asyncio.to_thread(_create_bucket)
            return
        except Exception:
            if attempt == retries:
                raise
            await asyncio.sleep(delay)


async def check() -> None:
    """健康检查：bucket 可访问。"""
    if not await asyncio.to_thread(_bucket_exists):
        raise RuntimeError(f"bucket {settings.s3_bucket} 不存在")


async def put_json(key: str, data: Any) -> None:
    body = json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8")
    await asyncio.to_thread(
        _client().put_object,
        Bucket=settings.s3_bucket,
        Key=key,
        Body=body,
        ContentType="application/json",
    )


async def put_bytes(key: str, body: bytes, content_type: str) -> None:
    await asyncio.to_thread(
        _client().put_object,
        Bucket=settings.s3_bucket,
        Key=key,
        Body=body,
        ContentType=content_type,
    )


def _get_bytes_sync(key: str) -> bytes:
    response = _client().get_object(Bucket=settings.s3_bucket, Key=key)
    body = response["Body"]
    try:
        return body.read()
    finally:
        body.close()


async def get_bytes(key: str) -> bytes:
    return await asyncio.to_thread(_get_bytes_sync, key)


async def delete_object(key: str) -> None:
    await asyncio.to_thread(_client().delete_object, Bucket=settings.s3_bucket, Key=key)


async def presigned_get_url(key: str, expires_in: int = 3600) -> str:
    return _public_client().generate_presigned_url(
        "get_object",
        Params={"Bucket": settings.s3_bucket, "Key": key},
        ExpiresIn=expires_in,
    )


def _safe_note(value: Any, label: str, max_length: int) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{label}无效")
    trimmed = value.strip()
    if (
        not trimmed
        or len(trimmed) > max_length
        or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in trimmed)
    ):
        raise ValueError(f"{label}无效")
    return trimmed


def decode_evidence_media(payload: Any) -> tuple[str, bytes, str, str]:
    """Validate a worker inbound redacted media capture and return its bytes.

    Shared by hosted regression and exploration evidence paths so both reject
    unsupported media, oversized or mismatched content, unredacted captures and
    malformed base64 identically.
    """
    if not isinstance(payload, dict):
        raise ValueError("截图证据格式无效")
    if payload.get("status") != "AVAILABLE":
        raise ValueError("截图证据状态无效")
    media_type = payload.get("media_type")
    if not isinstance(media_type, str) or media_type not in EVIDENCE_MEDIA_TYPES:
        raise ValueError("不支持的证据媒体类型")
    encoded = payload.get("data_base64")
    if not isinstance(encoded, str) or not encoded:
        raise ValueError("截图证据缺少内容")
    max_encoded = ((MAX_EVIDENCE_BYTES + 2) // 3) * 4
    if len(encoded) > max_encoded:
        raise ValueError("截图证据超过大小上限")
    try:
        data = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("截图证据编码无效") from exc
    if not data or len(data) > MAX_EVIDENCE_BYTES:
        raise ValueError("截图证据超过大小上限")
    claimed_bytes = payload.get("bytes")
    if type(claimed_bytes) is not int or claimed_bytes != len(data):
        raise ValueError("截图证据大小不一致")
    digest = hashlib.sha256(data).hexdigest()
    claimed_sha = payload.get("sha256")
    if not isinstance(claimed_sha, str) or claimed_sha != digest:
        raise ValueError("截图证据摘要不一致")
    if payload.get("redacted") is not True:
        raise ValueError("截图证据未标记为脱敏")
    description = _safe_note(payload.get("description"), "截图安全说明", 500)
    if media_type == "image/png" and not data.startswith(_PNG_MAGIC):
        raise ValueError("截图证据内容不是 PNG")
    if media_type == "image/jpeg" and not data.startswith(_JPEG_MAGIC):
        raise ValueError("截图证据内容不是 JPEG")
    return media_type, data, digest, description
