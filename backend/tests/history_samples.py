"""仅供测试的历史探索样本装载。

复用现有 ORM、Evidence 校验与测试站脱敏记录，直接写入已隔离的测试库或
`runner/lib/isolated-platform.js` 新建的临时库。默认业务库在建立连接前即被拒绝。
本模块不是 HTTP 接口，也不提供面向用户的导入命令。
"""

from __future__ import annotations

import argparse
import asyncio
import json
import re
import sys
from pathlib import Path
from typing import Any

from sqlalchemy.engine import make_url

from test_lens.config import settings
from test_lens.exploration.models import (
    ExplorationModel,
    ExplorationRequestModel,
    ExplorationReviewModel,
)
from test_lens.exploration.schemas import (
    SaveExploration,
    SaveExplorationRequest,
    SaveExplorationReview,
    canonical_http_url,
    http_url_origin,
)
from test_lens.identity.models import UserModel  # noqa: F401 - register users FK metadata
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory, engine
from test_lens.shared.ids import new_id
from test_lens.shared.schemas import ID_PATTERN

REPO_ROOT = Path(__file__).resolve().parents[2]
REPLAY_RECORD_PATH = REPO_ROOT / "selftest" / "replay-exploration.json"
DEFAULT_BUSINESS_DB = "test_lens"
DEFAULT_BUDGET: dict[str, int] = {
    "max_steps": 8,
    "max_model_calls": 8,
    "max_duration_ms": 60_000,
}
# isolated-platform.js 临时库命名：test_lens_<label>_<pid>_<随机后缀>，最长截断到 60 字符。
_ISOLATED_TEMP_DB = re.compile(r"^test_lens_[a-z0-9_]+_\d+_[a-z0-9]{1,6}$")


def require_isolated_database(database_url: str) -> str:
    """只允许 `<db>_test` 测试库或隔离平台新建的临时库。"""
    try:
        parsed = make_url(database_url)
    except Exception as exc:
        raise ValueError("无法解析历史样本数据库连接") from exc
    name = parsed.database or ""
    if not name:
        raise ValueError("历史样本只能装载到隔离数据库")
    if name == DEFAULT_BUSINESS_DB or name in {"postgres", "template0", "template1"}:
        raise ValueError(f"拒绝向非隔离数据库装载历史样本: {name}")
    if name.endswith("_test") and name != "_test":
        return name
    if _ISOLATED_TEMP_DB.fullmatch(name):
        return name
    raise ValueError(f"拒绝向非隔离数据库装载历史样本: {name}")


def load_test_site_record() -> dict[str, Any]:
    """读取现有隔离测试站保存的脱敏探索记录。"""
    raw = json.loads(REPLAY_RECORD_PATH.read_text(encoding="utf-8"))
    return {
        "url": raw["url"],
        "goal": raw["goal"],
        "stop_reason": raw["stop_reason"],
        "steps": raw["steps"],
        "missing_evidence": raw.get("missing_evidence", []),
    }


def _ensure_id(value: str | None, prefix: str) -> str:
    if value is None:
        return new_id(prefix)
    if not re.fullmatch(ID_PATTERN, value):
        raise ValueError(f"无效的样本编号: {value}")
    return value


def _validated_request(
    *,
    url: str,
    goal: str,
    authorized_origins: list[str] | None,
    budget: dict[str, Any] | None,
    target_id: str | None,
) -> SaveExplorationRequest:
    origins = authorized_origins or [http_url_origin(url)]
    payload = SaveExplorationRequest.model_validate(
        {
            "url": url,
            "goal": goal,
            "authorized_origins": origins,
            "budget": budget or DEFAULT_BUDGET,
            "target_id": target_id,
        }
    )
    if http_url_origin(url) not in payload.authorized_origins:
        raise ValueError("授权来源必须包含目标网址的来源")
    return payload


def _request_row(
    *,
    request_id: str,
    url: str,
    goal: str,
    authorized_origins: list[str] | None,
    budget: dict[str, Any] | None,
    target_id: str | None,
    owner_user_id: str | None,
    retry_of_request_id: str | None,
    created_ms: int,
) -> ExplorationRequestModel:
    payload = _validated_request(
        url=url,
        goal=goal,
        authorized_origins=authorized_origins,
        budget=budget,
        target_id=target_id,
    )
    wire = payload.model_dump(mode="json")
    return ExplorationRequestModel(
        id=request_id,
        url=payload.url,
        goal=payload.goal,
        authorized_origins=wire["authorized_origins"],
        budget=wire["budget"],
        target_id=payload.target_id,
        owner_user_id=owner_user_id,
        retry_of_request_id=retry_of_request_id,
        request_key=None,
        request_sha=None,
        created_ms=created_ms,
    )


async def seed_history_request(
    *,
    request_id: str | None = None,
    url: str | None = None,
    goal: str | None = None,
    authorized_origins: list[str] | None = None,
    budget: dict[str, Any] | None = None,
    target_id: str | None = None,
    owner_user_id: str | None = None,
    retry_of_request_id: str | None = None,
    created_ms: int | None = None,
) -> str:
    """写入一条历史探索请求，返回请求编号。"""
    require_isolated_database(settings.database_url)
    record = load_test_site_record()
    row = _request_row(
        request_id=_ensure_id(request_id, "req"),
        url=url or record["url"],
        goal=goal or record["goal"],
        authorized_origins=authorized_origins,
        budget=budget,
        target_id=target_id,
        owner_user_id=owner_user_id,
        retry_of_request_id=retry_of_request_id,
        created_ms=created_ms if created_ms is not None else now_ms(),
    )
    async with async_session_factory() as session:
        async with session.begin():
            session.add(row)
    return row.id


async def seed_history_sample(
    *,
    exploration_id: str | None = None,
    request_id: str | None = None,
    create_request: bool = False,
    url: str | None = None,
    goal: str | None = None,
    stop_reason: str | None = None,
    steps: list[dict[str, Any]] | None = None,
    missing_evidence: list[str] | None = None,
    authorized_origins: list[str] | None = None,
    budget: dict[str, Any] | None = None,
    target_id: str | None = None,
    owner_user_id: str | None = None,
    created_ms: int | None = None,
    reviews: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """写入历史探索样本并返回编号。

    `request_id` 可关联已存在的请求，也可配合 `create_request=True` 作为新建请求的编号。
    不创建 `exploration_executions` 行，因此样本始终是历史记录而不是托管执行。
    """
    require_isolated_database(settings.database_url)
    record = load_test_site_record()
    base_ms = created_ms if created_ms is not None else now_ms()
    review_specs = list(reviews or [])
    exp_id = _ensure_id(exploration_id, "exp")

    async with async_session_factory() as session:
        async with session.begin():
            linked_request = None
            if request_id is not None and not create_request:
                linked_request = await session.get(ExplorationRequestModel, request_id)
                if linked_request is None:
                    raise ValueError("历史样本关联的探索请求不存在")
                if url is not None and canonical_http_url(url) != canonical_http_url(
                    linked_request.url
                ):
                    raise ValueError("历史样本网址与关联请求不一致")
                if goal is not None and goal.strip() != linked_request.goal.strip():
                    raise ValueError("历史样本目标与关联请求不一致")
                if owner_user_id is None:
                    owner_user_id = linked_request.owner_user_id

            effective_url = (
                url or (linked_request.url if linked_request is not None else None) or record["url"]
            )
            effective_goal = (
                goal
                or (linked_request.goal if linked_request is not None else None)
                or record["goal"]
            )

            if create_request:
                request_row = _request_row(
                    request_id=_ensure_id(request_id, "req"),
                    url=effective_url,
                    goal=effective_goal,
                    authorized_origins=authorized_origins,
                    budget=budget,
                    target_id=target_id,
                    owner_user_id=owner_user_id,
                    retry_of_request_id=None,
                    created_ms=base_ms,
                )
                session.add(request_row)
                await session.flush()
                request_id = request_row.id

            exploration = SaveExploration.model_validate(
                {
                    "url": effective_url,
                    "goal": effective_goal,
                    "stop_reason": stop_reason
                    if stop_reason is not None
                    else record["stop_reason"],
                    "steps": steps if steps is not None else record["steps"],
                    "missing_evidence": missing_evidence
                    if missing_evidence is not None
                    else record["missing_evidence"],
                }
            )
            wire = exploration.model_dump(mode="json", exclude_none=True)
            session.add(
                ExplorationModel(
                    id=exp_id,
                    url=wire["url"],
                    goal=wire["goal"],
                    stop_reason=wire["stop_reason"],
                    steps=wire["steps"],
                    missing_evidence=wire["missing_evidence"],
                    exploration_request_id=request_id,
                    owner_user_id=owner_user_id,
                    request_key=None,
                    request_sha=None,
                    created_ms=base_ms + 1,
                )
            )
            await session.flush()

            review_ids: list[str] = []
            for index, spec in enumerate(review_specs):
                review_payload = SaveExplorationReview.model_validate(
                    {"decision": spec["decision"], "reason": spec["reason"]}
                )
                review_id = _ensure_id(spec.get("id"), "rev")
                session.add(
                    ExplorationReviewModel(
                        id=review_id,
                        exploration_id=exp_id,
                        owner_user_id=spec.get("owner_user_id", owner_user_id),
                        decision=review_payload.decision.value,
                        reason=review_payload.reason,
                        request_key=None,
                        request_sha=None,
                        created_ms=base_ms + 10 + index,
                    )
                )
                review_ids.append(review_id)

    return {
        "request_id": request_id,
        "exploration_id": exp_id,
        "review_ids": review_ids,
    }


def _main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="装载隔离数据库的历史探索样本")
    parser.add_argument("--json", help="JSON 装载参数；缺省从标准输入读取")
    args = parser.parse_args(argv)
    raw = args.json if args.json is not None else sys.stdin.read()
    payload = json.loads(raw) if raw.strip() else {}
    require_isolated_database(settings.database_url)
    mode = payload.pop("mode", "sample")

    async def run() -> dict[str, Any]:
        try:
            if mode == "request":
                return {"request_id": await seed_history_request(**payload)}
            if mode == "sample":
                return await seed_history_sample(**payload)
            raise ValueError(f"未知的装载模式: {mode}")
        finally:
            await engine.dispose()

    result = asyncio.run(run())
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(_main(sys.argv[1:]))
