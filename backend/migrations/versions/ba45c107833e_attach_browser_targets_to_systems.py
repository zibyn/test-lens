"""attach browser targets to systems

Revision ID: ba45c107833e
Revises: efe67e3e0f62
Create Date: 2026-12-25 09:39:50.781144

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = 'ba45c107833e'
down_revision: Union[str, Sequence[str], None] = 'efe67e3e0f62'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_FK_NAME = 'browser_targets_system_id_fkey'
_INDEX_NAME = 'browser_targets_system'


def upgrade() -> None:
    """Upgrade schema."""
    # Older rows may have no system or a system that no longer exists. Give each
    # such access entry its own placeholder system before enforcing ownership.
    op.execute(
        """
        WITH missing AS (
            SELECT bt.id AS target_id,
                   'legacy_' || substr(md5(bt.id), 1, 16) AS system_id,
                   COALESCE(NULLIF(bt.name, ''), bt.id) AS name,
                   bt.created_ms
            FROM browser_targets bt
            LEFT JOIN systems s ON s.id = bt.system_id
            WHERE s.id IS NULL
        ), created AS (
            INSERT INTO systems (id, name, description, created_ms)
            SELECT system_id,
                   left(name, 200),
                   '迁移自动创建：原独立站点 ' || target_id,
                   created_ms
            FROM missing
            ON CONFLICT (id) DO NOTHING
        )
        UPDATE browser_targets bt
        SET system_id = missing.system_id
        FROM missing
        WHERE bt.id = missing.target_id
        """
    )
    op.alter_column('browser_targets', 'system_id',
               existing_type=sa.TEXT(),
               nullable=False)
    op.create_index(_INDEX_NAME, 'browser_targets', ['system_id'], unique=False)
    op.create_foreign_key(_FK_NAME, 'browser_targets', 'systems', ['system_id'], ['id'])
    op.drop_column('browser_targets', 'build_id')


def downgrade() -> None:
    """Downgrade schema."""
    op.add_column('browser_targets', sa.Column('build_id', sa.TEXT(), autoincrement=False, nullable=True))
    op.drop_constraint(_FK_NAME, 'browser_targets', type_='foreignkey')
    op.drop_index(_INDEX_NAME, table_name='browser_targets')
    op.alter_column('browser_targets', 'system_id',
               existing_type=sa.TEXT(),
               nullable=True)
