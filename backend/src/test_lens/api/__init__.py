from fastapi import APIRouter

from test_lens.api import artifacts, health, runs, suites, targets, trials

api_router = APIRouter()
api_router.include_router(health.router, tags=["health"])

v1_router = APIRouter(prefix="/v1")
v1_router.include_router(targets.router, tags=["targets"])
v1_router.include_router(suites.router, tags=["suites"])
v1_router.include_router(runs.router, tags=["runs"])
v1_router.include_router(trials.router, tags=["trials"])
v1_router.include_router(artifacts.router, tags=["artifacts"])
api_router.include_router(v1_router)

__all__ = ["api_router"]
