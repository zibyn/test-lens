import uuid
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import RedirectResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from test_lens import storage
from test_lens.db import get_session
from test_lens.models import Run, RunStatus
from test_lens.schemas import RunCreate, RunRead
from test_lens.tasks import execute_run

router = APIRouter()

SessionDep = Annotated[AsyncSession, Depends(get_session)]


@router.post("", response_model=RunRead, status_code=status.HTTP_201_CREATED)
async def create_run(payload: RunCreate, session: SessionDep) -> Run:
    run = Run(name=payload.name)
    session.add(run)
    await session.commit()
    await session.refresh(run)

    try:
        await execute_run.kiq(str(run.id))
    except Exception as exc:
        # 入队失败时不能留下永远 pending 的记录
        run.status = RunStatus.failed
        run.error = f"任务入队失败: {exc}"
        run.finished_at = datetime.now(UTC)
        await session.commit()
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="任务队列不可用"
        ) from exc
    return run


@router.get("", response_model=list[RunRead])
async def list_runs(
    session: SessionDep,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> list[Run]:
    result = await session.scalars(
        select(Run).order_by(Run.created_at.desc()).limit(limit).offset(offset)
    )
    return list(result)


@router.get("/{run_id}", response_model=RunRead)
async def get_run(run_id: uuid.UUID, session: SessionDep) -> Run:
    run = await session.get(Run, run_id)
    if run is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="评测运行不存在")
    return run


@router.get(
    "/{run_id}/report",
    status_code=status.HTTP_307_TEMPORARY_REDIRECT,
    response_class=RedirectResponse,
    responses={404: {"description": "运行或报告不存在"}},
)
async def download_report(run_id: uuid.UUID, session: SessionDep) -> RedirectResponse:
    run = await session.get(Run, run_id)
    if run is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="评测运行不存在")
    if not run.report_key:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="报告尚未生成")
    url = await storage.presigned_get_url(run.report_key)
    return RedirectResponse(url, status_code=status.HTTP_307_TEMPORARY_REDIRECT)
