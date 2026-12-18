from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Path

from test_lens import application
from test_lens.api.common import ERROR_RESPONSE, StrictAPIRoute
from test_lens.schemas import ID_PATTERN, Detail

router = APIRouter(route_class=StrictAPIRoute, responses=ERROR_RESPONSE)


@router.get("/trials/{trial_id}", response_model=Detail)
async def get_trial(trial_id: Annotated[str, Path(pattern=ID_PATTERN)]) -> Detail:
    return await application.get_trial(trial_id)
