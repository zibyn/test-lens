"""allow manual suite drafts

Revision ID: de3fe028173e
Revises: 816e674490c6
Create Date: 2026-12-23 20:55:35.495245

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = 'de3fe028173e'
down_revision: Union[str, Sequence[str], None] = '816e674490c6'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    op.drop_constraint('suite_drafts_kind_check', 'suite_drafts', type_='check')
    op.create_check_constraint(
        'suite_drafts_kind_check',
        'suite_drafts',
        "kind IN ('checklist', 'discovery', 'manual')",
    )


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_constraint('suite_drafts_kind_check', 'suite_drafts', type_='check')
    op.create_check_constraint(
        'suite_drafts_kind_check',
        'suite_drafts',
        "kind IN ('checklist', 'discovery')",
    )
