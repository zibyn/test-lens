"""add exploration reviews

Revision ID: 4d7c2a9f1b6e
Revises: 683971b8467d
Create Date: 2026-12-21 21:10:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision: str = '4d7c2a9f1b6e'
down_revision: Union[str, Sequence[str], None] = '683971b8467d'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Append-only exploration review decisions."""
    op.create_table(
        'exploration_reviews',
        sa.Column('id', sa.Text(), nullable=False),
        sa.Column('exploration_id', sa.Text(), nullable=False),
        sa.Column('decision', sa.Text(), nullable=False),
        sa.Column('reason', sa.Text(), nullable=False),
        sa.Column('request_key', sa.Text(), nullable=True),
        sa.Column('request_sha', sa.Text(), nullable=True),
        sa.Column('created_ms', sa.BigInteger(), nullable=False),
        sa.CheckConstraint(
            "decision IN ('REJECTED', 'NEEDS_EVIDENCE', 'CONFIRMED')",
            name='exploration_reviews_decision_check',
        ),
        sa.CheckConstraint('length(reason) > 0', name='exploration_reviews_reason_check'),
        sa.CheckConstraint(
            'request_sha IS NULL OR length(request_sha) = 64',
            name='exploration_reviews_request_sha_check',
        ),
        sa.ForeignKeyConstraint(['exploration_id'], ['explorations.id']),
        sa.PrimaryKeyConstraint('id'),
        sa.UniqueConstraint('request_key'),
    )
    op.create_index(
        'exploration_reviews_history',
        'exploration_reviews',
        ['exploration_id', 'created_ms', 'id'],
    )
    op.execute(
        "CREATE TRIGGER immutable_exploration_reviews BEFORE UPDATE ON exploration_reviews "
        "FOR EACH ROW EXECUTE FUNCTION test_lens_abort('IMMUTABLE_EXPLORATION_REVIEW')"
    )
    op.execute(
        "CREATE TRIGGER keep_exploration_reviews BEFORE DELETE ON exploration_reviews "
        "FOR EACH ROW EXECUTE FUNCTION test_lens_abort('IMMUTABLE_EXPLORATION_REVIEW')"
    )


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_index('exploration_reviews_history', table_name='exploration_reviews')
    op.drop_table('exploration_reviews')
