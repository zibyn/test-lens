"""RustFS（S3 兼容）对象存储封装。

boto3 是同步 SDK，涉及网络的调用通过 asyncio.to_thread 放进线程执行。
"""

import asyncio
import json
from functools import lru_cache
from typing import Any

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

from test_lens.config import settings

_NOT_FOUND_CODES = {"404", "NoSuchBucket", "NotFound"}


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
