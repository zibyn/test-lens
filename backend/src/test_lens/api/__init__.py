from fastapi import APIRouter, Depends

from test_lens import browser_stream
from test_lens.api import health
from test_lens.catalog import api as catalog_api
from test_lens.evaluation import api as evaluation_api
from test_lens.execution import api as execution_api
from test_lens.exploration import api as exploration_api
from test_lens.identity import api as identity_api
from test_lens.identity.auth import require_principal
from test_lens.reporting import api as reporting_api
from test_lens.suites import api as suites_api

api_router = APIRouter()
api_router.include_router(health.router, tags=["health"])

v1_router = APIRouter(prefix="/v1")
v1_router.include_router(identity_api.router, tags=["identity"])
v1_router.include_router(browser_stream.router, tags=["browser-stream"])
_protected = [Depends(require_principal)]
v1_router.include_router(catalog_api.router, tags=["catalog"], dependencies=_protected)
v1_router.include_router(suites_api.router, tags=["suites"], dependencies=_protected)
v1_router.include_router(exploration_api.router, tags=["exploration"], dependencies=_protected)
v1_router.include_router(execution_api.router, tags=["execution"], dependencies=_protected)
v1_router.include_router(evaluation_api.router, tags=["evaluation"], dependencies=_protected)
v1_router.include_router(reporting_api.router, tags=["reporting"], dependencies=_protected)
api_router.include_router(v1_router)

__all__ = ["api_router"]
