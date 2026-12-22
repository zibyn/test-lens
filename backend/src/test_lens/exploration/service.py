"""Exploration record persistence. Saving never contacts the target URL."""

from __future__ import annotations

from sqlalchemy import func, select, text
from sqlalchemy.exc import IntegrityError

from test_lens.exploration.models import (
    ExplorationModel,
    ExplorationRequestModel,
    ExplorationReviewModel,
)
from test_lens.exploration.schemas import (
    Exploration,
    ExplorationList,
    ExplorationListItem,
    ExplorationRequest,
    ExplorationRequestList,
    ExplorationRequestResult,
    ExplorationReview,
    SaveExploration,
    SaveExplorationRequest,
    SaveExplorationReview,
    canonical_http_url,
    http_url_origin,
)
from test_lens.identity import service as identity_service
from test_lens.identity.ownership import require_personal, visible_clause, visible_to
from test_lens.identity.principal import Principal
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
            "exploration_request_id": row.exploration_request_id,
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


def _replay_conflict() -> ApiError:
    return ApiError(
        409,
        "IDEMPOTENCY_CONFLICT",
        "幂等键已被不同请求使用",
        "Idempotency-Key",
    )


def _replay_owner_ok(owner_user_id: str | None, principal: Principal) -> bool:
    return owner_user_id is None or owner_user_id == principal.user_id


async def _replay(key: str, request_sha: str, principal: Principal) -> Exploration | None:
    async with async_session_factory() as session:
        row = (
            await session.execute(
                select(ExplorationModel).where(ExplorationModel.request_key == key)
            )
        ).scalar_one_or_none()
    if row is None:
        return None
    if not _replay_owner_ok(row.owner_user_id, principal) or row.request_sha != request_sha:
        raise _replay_conflict()
    return _response(row)


async def _replay_request(
    key: str, request_sha: str, principal: Principal
) -> ExplorationRequest | None:
    async with async_session_factory() as session:
        row = (
            await session.execute(
                select(ExplorationRequestModel).where(ExplorationRequestModel.request_key == key)
            )
        ).scalar_one_or_none()
    if row is None:
        return None
    if not _replay_owner_ok(row.owner_user_id, principal) or row.request_sha != request_sha:
        raise _replay_conflict()
    return _request_response(row)


def _request_response(
    row: ExplorationRequestModel,
    result: ExplorationModel | None = None,
    latest_review: ExplorationReviewModel | None = None,
) -> ExplorationRequest:
    result_ref = (
        None
        if result is None
        else ExplorationRequestResult.model_validate(
            {
                "id": result.id,
                "stop_reason": result.stop_reason,
                "latest_review": (
                    _review_response(latest_review) if latest_review is not None else None
                ),
                "created_ms": result.created_ms,
            }
        )
    )
    return ExplorationRequest.model_validate(
        {
            "id": row.id,
            "url": row.url,
            "goal": row.goal,
            "authorized_origins": row.authorized_origins,
            "budget": row.budget,
            "target_id": row.target_id,
            "result": result_ref,
            "created_ms": row.created_ms,
        }
    )


async def create_request(
    payload: SaveExplorationRequest,
    idempotency_key: str | None,
    principal: Principal,
) -> ExplorationRequest:
    if http_url_origin(payload.url) not in payload.authorized_origins:
        raise ApiError(
            422,
            "VALIDATION_ERROR",
            "授权来源必须包含目标网址的来源",
            "authorized_origins",
        )
    target_id = identity_service.resolve_target(
        principal,
        url=payload.url,
        authorized_origins=payload.authorized_origins,
        target_id=payload.target_id,
    )
    wire = payload.model_dump(mode="json")
    request_sha = canonical_sha(wire)
    if idempotency_key is not None:
        existing = await _replay_request(idempotency_key, request_sha, principal)
        if existing is not None:
            return existing
    row = ExplorationRequestModel(
        id=new_id("req"),
        url=payload.url,
        goal=payload.goal,
        authorized_origins=wire["authorized_origins"],
        budget=wire["budget"],
        target_id=target_id,
        owner_user_id=principal.user_id,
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
        existing = await _replay_request(idempotency_key, request_sha, principal)
        if existing is not None:
            return existing
        raise
    return _request_response(row)


def _same_delivery(row: ExplorationModel, wire: dict) -> bool:
    return (
        row.url == wire["url"]
        and row.goal == wire["goal"]
        and row.stop_reason == wire["stop_reason"]
        and row.steps == wire["steps"]
        and row.missing_evidence == wire["missing_evidence"]
    )


async def _exploration_for_request(session, request_id: str) -> ExplorationModel | None:
    return await session.scalar(
        select(ExplorationModel).where(ExplorationModel.exploration_request_id == request_id)
    )


async def create_exploration(
    payload: SaveExploration, idempotency_key: str | None, principal: Principal
) -> Exploration:
    wire = payload.model_dump(mode="json", exclude_none=True)
    hash_wire = payload.model_dump(mode="json")
    if hash_wire.get("exploration_request_id") is None:
        hash_wire.pop("exploration_request_id", None)
    request_sha = canonical_sha(hash_wire)
    if idempotency_key is not None:
        existing = await _replay(idempotency_key, request_sha, principal)
        if existing is not None:
            return existing
    request_id = payload.exploration_request_id
    row = ExplorationModel(
        id=new_id("exp"),
        url=payload.url,
        goal=payload.goal,
        stop_reason=payload.stop_reason,
        steps=wire["steps"],
        missing_evidence=wire["missing_evidence"],
        exploration_request_id=request_id,
        owner_user_id=principal.user_id,
        request_key=idempotency_key,
        request_sha=request_sha if idempotency_key is not None else None,
        created_ms=now_ms(),
    )
    try:
        async with async_session_factory() as session:
            async with session.begin():
                if request_id is not None:
                    target = (
                        await session.execute(
                            select(ExplorationRequestModel)
                            .where(ExplorationRequestModel.id == request_id)
                            .with_for_update()
                        )
                    ).scalar_one_or_none()
                    if target is None or target.owner_user_id != principal.user_id:
                        raise ApiError(
                            404,
                            "EXPLORATION_REQUEST_NOT_FOUND",
                            "探索请求不存在",
                            "exploration_request_id",
                        )
                    goal_matches = payload.goal.strip() == target.goal
                    url_matches = canonical_http_url(payload.url) == canonical_http_url(target.url)
                    if not goal_matches or not url_matches:
                        raise ApiError(
                            422,
                            "EXPLORATION_REQUEST_MISMATCH",
                            "探索结果与请求的网址或目标不一致",
                            "goal" if not goal_matches else "url",
                        )
                    existing = await _exploration_for_request(session, request_id)
                    if existing is not None:
                        if _same_delivery(existing, wire):
                            return _response(existing)
                        raise ApiError(
                            409,
                            "EXPLORATION_REQUEST_CONFLICT",
                            "该探索请求已交付不同结果",
                            "exploration_request_id",
                        )
                session.add(row)
    except IntegrityError:
        if idempotency_key is not None:
            existing = await _replay(idempotency_key, request_sha, principal)
            if existing is not None:
                return existing
        if request_id is not None:
            async with async_session_factory() as session:
                existing = await _exploration_for_request(session, request_id)
            if existing is not None:
                if _same_delivery(existing, wire):
                    return _response(existing)
                raise ApiError(
                    409,
                    "EXPLORATION_REQUEST_CONFLICT",
                    "该探索请求已交付不同结果",
                    "exploration_request_id",
                ) from None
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


async def get_exploration(exploration_id: str, principal: Principal) -> Exploration:
    async with async_session_factory() as session:
        row = await session.get(ExplorationModel, exploration_id)
        if row is None or not visible_to(row.owner_user_id, principal.user_id):
            raise ApiError(404, "NOT_FOUND", "探索记录不存在")
        reviews = await _reviews_for(session, exploration_id)
    return _response(row, reviews)


async def _latest_review(session, exploration_id: str) -> ExplorationReviewModel | None:
    return await session.scalar(
        select(ExplorationReviewModel)
        .where(ExplorationReviewModel.exploration_id == exploration_id)
        .order_by(ExplorationReviewModel.created_ms.desc(), ExplorationReviewModel.id.desc())
        .limit(1)
    )


async def get_request(request_id: str, principal: Principal) -> ExplorationRequest:
    async with async_session_factory() as session:
        row = await session.get(ExplorationRequestModel, request_id)
        if row is None or not visible_to(row.owner_user_id, principal.user_id):
            raise ApiError(404, "NOT_FOUND", "探索请求不存在")
        result = await _exploration_for_request(session, request_id)
        if result is not None and not visible_to(result.owner_user_id, principal.user_id):
            result = None
        latest = await _latest_review(session, result.id) if result is not None else None
    return _request_response(row, result, latest)


async def list_requests(offset: int, limit: int, principal: Principal) -> ExplorationRequestList:
    owner_filter = visible_clause(ExplorationRequestModel.owner_user_id, principal.user_id)
    async with async_session_factory() as session:
        total = await session.scalar(
            select(func.count()).select_from(ExplorationRequestModel).where(owner_filter)
        )
        rows = list(
            (
                await session.scalars(
                    select(ExplorationRequestModel)
                    .where(owner_filter)
                    .order_by(
                        ExplorationRequestModel.created_ms.desc(),
                        ExplorationRequestModel.id.desc(),
                    )
                    .offset(offset)
                    .limit(limit)
                )
            ).all()
        )
        ids = [row.id for row in rows]
        results = (
            list(
                (
                    await session.scalars(
                        select(ExplorationModel).where(
                            ExplorationModel.exploration_request_id.in_(ids),
                            visible_clause(ExplorationModel.owner_user_id, principal.user_id),
                        )
                    )
                ).all()
            )
            if ids
            else []
        )
        result_ids = [item.id for item in results]
        reviews = (
            list(
                (
                    await session.scalars(
                        select(ExplorationReviewModel)
                        .where(ExplorationReviewModel.exploration_id.in_(result_ids))
                        .order_by(
                            ExplorationReviewModel.created_ms.desc(),
                            ExplorationReviewModel.id.desc(),
                        )
                    )
                ).all()
            )
            if result_ids
            else []
        )
    results_by_request = {item.exploration_request_id: item for item in results}
    latest_by_exploration: dict[str, ExplorationReviewModel] = {}
    for review in reviews:
        latest_by_exploration.setdefault(review.exploration_id, review)
    items = []
    for row in rows:
        result = results_by_request.get(row.id)
        latest = latest_by_exploration.get(result.id) if result is not None else None
        items.append(_request_response(row, result, latest))
    return ExplorationRequestList(items=items, total=int(total or 0))


async def _replay_review(
    key: str, request_sha: str, principal: Principal
) -> ExplorationReview | None:
    async with async_session_factory() as session:
        row = (
            await session.execute(
                select(ExplorationReviewModel).where(ExplorationReviewModel.request_key == key)
            )
        ).scalar_one_or_none()
    if row is None:
        return None
    if not _replay_owner_ok(row.owner_user_id, principal) or row.request_sha != request_sha:
        raise _replay_conflict()
    return _review_response(row)


async def save_review(
    exploration_id: str,
    payload: SaveExplorationReview,
    idempotency_key: str | None,
    principal: Principal,
) -> ExplorationReview:
    wire = {"exploration_id": exploration_id, **payload.model_dump(mode="json")}
    request_sha = canonical_sha(wire)
    if idempotency_key is not None:
        existing = await _replay_review(idempotency_key, request_sha, principal)
        if existing is not None:
            return existing
    try:
        async with async_session_factory() as session:
            async with session.begin():
                exploration = await session.get(ExplorationModel, exploration_id)
                if exploration is None:
                    raise ApiError(404, "NOT_FOUND", "探索记录不存在")
                require_personal(exploration.owner_user_id, principal.user_id, "探索记录不存在")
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
                    owner_user_id=principal.user_id,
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
        existing = await _replay_review(idempotency_key, request_sha, principal)
        if existing is not None:
            return existing
        raise
    return _review_response(row)


async def list_explorations(offset: int, limit: int, principal: Principal) -> ExplorationList:
    owner_filter = visible_clause(ExplorationModel.owner_user_id, principal.user_id)
    async with async_session_factory() as session:
        total = await session.scalar(
            select(func.count()).select_from(ExplorationModel).where(owner_filter)
        )
        rows = list(
            (
                await session.scalars(
                    select(ExplorationModel)
                    .where(owner_filter)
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
                exploration_request_id=row.exploration_request_id,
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
