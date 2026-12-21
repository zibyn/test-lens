"""add suite version idempotency

Revision ID: a8d2f4c6b1e9
Revises: 7b1e3c5a9d2f
Create Date: 2026-12-21 21:30:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = 'a8d2f4c6b1e9'
down_revision: Union[str, Sequence[str], None] = '7b1e3c5a9d2f'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('suite_versions', sa.Column('request_key', sa.Text(), nullable=True))
    op.add_column('suite_versions', sa.Column('request_sha', sa.Text(), nullable=True))
    op.create_unique_constraint(
        'suite_versions_request_key_key', 'suite_versions', ['request_key']
    )
    op.create_check_constraint(
        'suite_versions_request_sha_check',
        'suite_versions',
        'request_sha IS NULL OR length(request_sha) = 64',
    )


def downgrade() -> None:
    op.drop_constraint('suite_versions_request_sha_check', 'suite_versions', type_='check')
    op.drop_constraint('suite_versions_request_key_key', 'suite_versions', type_='unique')
    op.drop_column('suite_versions', 'request_sha')
    op.drop_column('suite_versions', 'request_key')
