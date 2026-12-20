from collections.abc import AsyncIterator

from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase

from test_lens.config import settings


class Base(DeclarativeBase):
    pass


engine = create_async_engine(settings.database_url, pool_pre_ping=True)
async_session_factory = async_sessionmaker(engine, expire_on_commit=False)


async def get_session() -> AsyncIterator[AsyncSession]:
    async with async_session_factory() as session:
        yield session


def is_lock_error(exc: BaseException) -> bool:
    return isinstance(exc, DBAPIError) and (
        "lock timeout" in str(exc).lower() or "lock_timeout" in str(exc).lower()
    )


async def set_lock_timeout(session: AsyncSession) -> None:
    await session.execute(text("SET LOCAL lock_timeout = '5000ms'"))
