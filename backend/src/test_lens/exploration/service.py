"""Exploration record persistence. Saving never contacts the target URL."""

from __future__ import annotations

from sqlalchemy import func, select, text
from sqlalchemy.exc import IntegrityError

from test_lens.exploration.models import ExplorationModel, ExplorationReviewModel
from test_lens.exploration.schemas import (
    Exploration,
    ExplorationList,
    ExplorationListItem,
    ExplorationReview,
    SaveExploration,
    SaveExplorationReview,
)
from test_lens.shared.canonical import canonical_sha
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory
from test_lens.shared.errors import ApiError
from test_lens.shared.ids import new_id


def _sources(steps: list[dict]) -> list[str]:
    return list(dict.fromkeys(step["source"] for step in steps))


def _missing_count(row: ExplorationModel) -> int:
    notes = set(row.missing_evidence)
    notes.update(
        f"步骤 {step['step']}：{step['missing_reason']}"
        for step in row.steps
        if step.get("missing_reason")
    )
    return len(notes)


def _response(
    row: ExplorationModel, reviews: list[ExplorationReviewModel] | None = None
) -> Exploration:
    return Exploration.model_validate(
        {
            "id": row.id,
            "url": row.url,
            "goal": row.goal,
            "stop_reason": row.stop_reason,
            "sources": _sources(row.steps),
            "steps": row.steps,
            "missing_evidence": row.missing_evidence,
            "reviews": [_review_response(review) for review in reviews or []],
            "created_ms": row.created_ms,
        }
    )


def _review_response(row: ExplorationReviewModel) -> ExplorationReview:
    return ExplorationReview.model_validate(
        {
            "id": row.id,
            "exploration_id": row.exploration_id,
            "decision": row.decision,
            "reason": row.reason,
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


async def _reviews_for(session, exploration_id: str) -> list[ExplorationReviewModel]:
    return list(
        (
            await session.scalars(
                select(ExplorationReviewModel)
                .where(ExplorationReviewModel.exploration_id == exploration_id)
                .order_by(ExplorationReviewModel.created_ms, ExplorationReviewModel.id)
            )
        ).all()
    )


async def get_exploration(exploration_id: str) -> Exploration:
    async with async_session_factory() as session:
        row = await session.get(ExplorationModel, exploration_id)
        if row is None:
            raise ApiError(404, "NOT_FOUND", "探索记录不存在")
        reviews = await _reviews_for(session, exploration_id)
    return _response(row, reviews)


async def _replay_review(key: str, request_sha: str) -> ExplorationReview | None:
    async with async_session_factory() as session:
        row = (
            await session.execute(
                select(ExplorationReviewModel).where(ExplorationReviewModel.request_key == key)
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
    return _review_response(row)


async def save_review(
    exploration_id: str, payload: SaveExplorationReview, idempotency_key: str | None
) -> ExplorationReview:
    wire = {"exploration_id": exploration_id, **payload.model_dump(mode="json")}
    request_sha = canonical_sha(wire)
    if idempotency_key is not None:
        existing = await _replay_review(idempotency_key, request_sha)
        if existing is not None:
            return existing
    try:
        async with async_session_factory() as session:
            async with session.begin():
                if await session.get(ExplorationModel, exploration_id) is None:
                    raise ApiError(404, "NOT_FOUND", "探索记录不存在")
                await session.execute(
                    text("SELECT pg_advisory_xact_lock(hashtext(:key))"),
                    {"key": f"exploration:{exploration_id}"},
                )
                latest_ms = await session.scalar(
                    select(func.max(ExplorationReviewModel.created_ms)).where(
                        ExplorationReviewModel.exploration_id == exploration_id
                    )
                )
                created = max(now_ms(), int(latest_ms) + 1 if latest_ms is not None else 0)
                row = ExplorationReviewModel(
                    id=new_id("rev"),
                    exploration_id=exploration_id,
                    decision=payload.decision.value,
                    reason=payload.reason,
                    request_key=idempotency_key,
                    request_sha=request_sha if idempotency_key is not None else None,
                    created_ms=created,
                )
                session.add(row)
    except IntegrityError:
        if idempotency_key is None:
            raise
        existing = await _replay_review(idempotency_key, request_sha)
        if existing is not None:
            return existing
        raise
    return _review_response(row)


async def list_explorations(offset: int, limit: int) -> ExplorationList:
    async with async_session_factory() as session:
        total = await session.scalar(select(func.count()).select_from(ExplorationModel))
        rows = list(
            (
                await session.scalars(
                    select(ExplorationModel)
                    .order_by(ExplorationModel.created_ms.desc(), ExplorationModel.id.desc())
                    .offset(offset)
                    .limit(limit)
                )
            ).all()
        )
        ids = [row.id for row in rows]
        reviews = (
            list(
                (
                    await session.scalars(
                        select(ExplorationReviewModel)
                        .where(ExplorationReviewModel.exploration_id.in_(ids))
                        .order_by(
                            ExplorationReviewModel.created_ms.desc(),
                            ExplorationReviewModel.id.desc(),
                        )
                    )
                ).all()
            )
            if ids
            else []
        )
    latest: dict[str, ExplorationReviewModel] = {}
    for review in reviews:
        latest.setdefault(review.exploration_id, review)
    return ExplorationList(
        items=[
            ExplorationListItem(
                id=row.id,
                url=row.url,
                goal=row.goal,
                stop_reason=row.stop_reason,
                sources=_sources(row.steps),
                steps_count=len(row.steps),
                missing_evidence_count=_missing_count(row),
                latest_review=(_review_response(latest[row.id]) if row.id in latest else None),
                created_ms=row.created_ms,
            )
            for row in rows
        ],
        total=int(total or 0),
    )
