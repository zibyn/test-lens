from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Path, Response

from test_lens import application
from test_lens.api.common import ERROR_RESPONSE, StrictAPIRoute
from test_lens.schemas import ID_PATTERN

router = APIRouter(route_class=StrictAPIRoute, responses=ERROR_RESPONSE)


@router.get(
    "/artifacts/{artifact_id}",
    response_class=Response,
    responses={
        200: {
            "content": {
                "application/octet-stream": {"schema": {"type": "string", "format": "binary"}}
            },
            "description": "成功",
        }
    },
)
async def get_artifact(
    artifact_id: Annotated[str, Path(pattern=ID_PATTERN)],
) -> Response:
    body = await application.get_artifact(artifact_id)
    return Response(content=body, media_type="application/octet-stream")
