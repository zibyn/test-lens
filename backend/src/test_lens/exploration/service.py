"""Exploration record persistence. Saving never contacts the target URL."""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from test_lens.exploration.models import ExplorationModel
from test_lens.exploration.schemas import Exploration, SaveExploration
from test_lens.shared.canonical import canonical_sha
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory
from test_lens.shared.errors import ApiError
from test_lens.shared.ids import new_id


def _sources(steps: list[dict]) -> list[str]:
    return list(dict.fromkeys(step["source"] for step in steps))


def _response(row: ExplorationModel) -> Exploration:
    return Exploration.model_validate(
        {
            "id": row.id,
            "url": row.url,
            "goal": row.goal,
            "stop_reason": row.stop_reason,
            "sources": _sources(row.steps),
            "steps": row.steps,
            "missing_evidence": row.missing_evidence,
            "created_ms": row.created_ms,
        }
    )


async def _replay(key: str, request_sha: str) -> Exploration | None:
    async with async_session_factory() as session:
        row = (
            await session.execute(
                select(ExplorationModel).where(ExplorationModel.request_key == key)
            )
        ).scalar_one_or_none()
    if row is None:
        return None
    if row.request_sha != request_sha:
        raise ApiError(
            409,
            "IDEMPOTENCY_CONFLICT",
            "幂等键已被不同请求使用",
            "Idempotency-Key",
        )
    return _response(row)


async def create_exploration(payload: SaveExploration, idempotency_key: str | None) -> Exploration:
    wire = payload.model_dump(mode="json")
    request_sha = canonical_sha(wire)
    if idempotency_key is not None:
        existing = await _replay(idempotency_key, request_sha)
        if existing is not None:
            return existing
    row = ExplorationModel(
        id=new_id("exp"),
        url=payload.url,
        goal=payload.goal,
        stop_reason=payload.stop_reason,
        steps=wire["steps"],
        missing_evidence=wire["missing_evidence"],
        request_key=idempotency_key,
        request_sha=request_sha if idempotency_key is not None else None,
        created_ms=now_ms(),
    )
    try:
        async with async_session_factory() as session:
            async with session.begin():
                session.add(row)
    except IntegrityError:
        if idempotency_key is None:
            raise
        existing = await _replay(idempotency_key, request_sha)
        if existing is not None:
            return existing
        raise
    return _response(row)


async def get_exploration(exploration_id: str) -> Exploration:
    async with async_session_factory() as session:
        row = await session.get(ExplorationModel, exploration_id)
    if row is None:
        raise ApiError(404, "NOT_FOUND", "探索记录不存在")
    return _response(row)
