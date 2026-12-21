"""add suite version discovery source

Revision ID: 7b1e3c5a9d2f
Revises: 4d7c2a9f1b6e
Create Date: 2026-12-21 21:20:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = '7b1e3c5a9d2f'
down_revision: Union[str, Sequence[str], None] = '4d7c2a9f1b6e'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Record which exploration review a suite version came from."""
    op.add_column(
        'suite_versions',
        sa.Column('source_exploration_id', sa.Text(), nullable=True),
    )
    op.add_column(
        'suite_versions',
        sa.Column('source_review_id', sa.Text(), nullable=True),
    )
    op.create_foreign_key(
        'suite_versions_source_exploration_fkey',
        'suite_versions',
        'explorations',
        ['source_exploration_id'],
        ['id'],
    )
    op.create_foreign_key(
        'suite_versions_source_review_fkey',
        'suite_versions',
        'exploration_reviews',
        ['source_review_id'],
        ['id'],
    )
    op.create_check_constraint(
        'suite_versions_source_check',
        'suite_versions',
        '(source_exploration_id IS NULL) = (source_review_id IS NULL)',
    )


def downgrade() -> None:
    op.drop_constraint('suite_versions_source_check', 'suite_versions', type_='check')
    op.drop_constraint('suite_versions_source_review_fkey', 'suite_versions', type_='foreignkey')
    op.drop_constraint(
        'suite_versions_source_exploration_fkey', 'suite_versions', type_='foreignkey'
    )
    op.drop_column('suite_versions', 'source_review_id')
    op.drop_column('suite_versions', 'source_exploration_id')
