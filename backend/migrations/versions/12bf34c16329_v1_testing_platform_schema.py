"""v1 testing platform schema

Revision ID: 12bf34c16329
Revises: 545704a62f7e
Create Date: 2026-12-18 21:22:42.103282

"""
from typing import Sequence, Union

from alembic import op

# revision identifiers, used by Alembic.
revision: str = '12bf34c16329'
down_revision: Union[str, Sequence[str], None] = '545704a62f7e'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _run(statement: str) -> None:
    op.execute(statement)


def upgrade() -> None:
    """Replace the placeholder runs table with the v1 normalized schema."""
    _run("DROP TABLE IF EXISTS runs CASCADE")
    _run("DROP TYPE IF EXISTS run_status")
    _run(
        """
        CREATE FUNCTION test_lens_abort() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
            RAISE EXCEPTION '%', TG_ARGV[0];
        END;
        $$
        """
    )
    _run(
        """
        CREATE FUNCTION test_lens_trial_new() RETURNS trigger
        LANGUAGE plpgsql AS $$
        DECLARE
            run_state TEXT;
            run_repeats INTEGER;
        BEGIN
            SELECT state, repeats INTO run_state, run_repeats
              FROM runs WHERE id = NEW.run_id;
            IF run_state <> 'QUEUED' OR NEW.rep > run_repeats THEN
                RAISE EXCEPTION 'INVALID_TRIAL';
            END IF;
            RETURN NEW;
        END;
        $$
        """
    )
    _run(
        """
        CREATE FUNCTION test_lens_report_ready() RETURNS trigger
        LANGUAGE plpgsql AS $$
        DECLARE
            run_expected INTEGER;
            terminal_count INTEGER;
            open_count INTEGER;
        BEGIN
            SELECT expected INTO run_expected FROM runs WHERE id = NEW.run_id;
            SELECT count(*) INTO terminal_count FROM trials
              WHERE run_id = NEW.run_id AND state IN ('DONE','CANCELLED');
            SELECT count(*) INTO open_count FROM trials
              WHERE run_id = NEW.run_id AND state IN ('READY','RUNNING');
            IF run_expected <> terminal_count OR open_count > 0 THEN
                RAISE EXCEPTION 'INCOMPLETE_RUN';
            END IF;
            RETURN NEW;
        END;
        $$
        """
    )
    _run(
        """
        CREATE FUNCTION test_lens_report_required() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
            IF NEW.state IN ('FINISHED','CANCELLED')
               AND NOT EXISTS (SELECT 1 FROM reports WHERE run_id = NEW.id) THEN
                RAISE EXCEPTION 'REPORT_REQUIRED';
            END IF;
            RETURN NEW;
        END;
        $$
        """
    )
    _run(
        """
        CREATE TABLE targets (
          id TEXT NOT NULL,
          rev INTEGER NOT NULL CONSTRAINT targets_rev_check CHECK (rev >= 1),
          spec JSONB NOT NULL CHECK (jsonb_typeof(spec) = 'object'),
          created_ms BIGINT NOT NULL,
          PRIMARY KEY (id, rev)
        )
        """
    )
    _run(
        """
        CREATE TABLE suites (
          id TEXT NOT NULL,
          rev INTEGER NOT NULL CONSTRAINT suites_rev_check CHECK (rev >= 1),
          spec JSONB NOT NULL CHECK (jsonb_typeof(spec) = 'object'),
          created_ms BIGINT NOT NULL,
          PRIMARY KEY (id, rev)
        )
        """
    )
    _run(
        "CREATE TRIGGER immutable_targets BEFORE UPDATE ON targets "
        "FOR EACH ROW EXECUTE FUNCTION test_lens_abort('IMMUTABLE_TARGET')"
    )
    _run(
        "CREATE TRIGGER keep_targets BEFORE DELETE ON targets "
        "FOR EACH ROW EXECUTE FUNCTION test_lens_abort('IMMUTABLE_TARGET')"
    )
    _run(
        "CREATE TRIGGER immutable_suites BEFORE UPDATE ON suites "
        "FOR EACH ROW EXECUTE FUNCTION test_lens_abort('IMMUTABLE_SUITE')"
    )
    _run(
        "CREATE TRIGGER keep_suites BEFORE DELETE ON suites "
        "FOR EACH ROW EXECUTE FUNCTION test_lens_abort('IMMUTABLE_SUITE')"
    )
    _run(
        """
        CREATE TABLE runs (
          id TEXT PRIMARY KEY,
          request_key TEXT NOT NULL UNIQUE,
          request_sha TEXT NOT NULL CONSTRAINT runs_request_sha_check CHECK (length(request_sha) = 64),
          target_id TEXT NOT NULL,
          target_rev INTEGER NOT NULL,
          suite_id TEXT NOT NULL,
          suite_rev INTEGER NOT NULL,
          basis_id TEXT REFERENCES runs(id),
          parent_id TEXT REFERENCES runs(id),
          scope TEXT NOT NULL CONSTRAINT runs_scope_check CHECK (scope IN ('all','selected','failed')),
          mode TEXT NOT NULL CONSTRAINT runs_mode_check CHECK (mode IN ('live','import')),
          repeats INTEGER NOT NULL CONSTRAINT runs_repeats_check CHECK (repeats BETWEEN 1 AND 10),
          expected INTEGER NOT NULL CONSTRAINT runs_expected_check CHECK (expected BETWEEN 1 AND 1000),
          manifest JSONB NOT NULL CHECK (jsonb_typeof(manifest) = 'object'),
          comparison_sha TEXT NOT NULL CONSTRAINT runs_comparison_sha_check CHECK (length(comparison_sha) = 64),
          state TEXT NOT NULL CONSTRAINT runs_state_check CHECK (state IN ('QUEUED','RUNNING','CANCELLING','FINISHED','CANCELLED')),
          created_ms BIGINT NOT NULL,
          ended_ms BIGINT,
          CONSTRAINT runs_target_fkey FOREIGN KEY (target_id, target_rev) REFERENCES targets(id, rev),
          CONSTRAINT runs_suite_fkey FOREIGN KEY (suite_id, suite_rev) REFERENCES suites(id, rev),
          CONSTRAINT runs_ended_check CHECK ((state IN ('FINISHED','CANCELLED')) = (ended_ms IS NOT NULL)),
          CONSTRAINT runs_parent_check CHECK ((scope = 'failed') = (parent_id IS NOT NULL)),
          CONSTRAINT runs_self_ref_check CHECK (id IS DISTINCT FROM basis_id AND id IS DISTINCT FROM parent_id)
        )
        """
    )
    _run("CREATE INDEX runs_history ON runs(suite_id, created_ms DESC, id)")
    _run("CREATE INDEX runs_active ON runs(state, created_ms, id)")
    _run(
        """
        CREATE TRIGGER runs_frozen BEFORE UPDATE OF id, request_key, request_sha,
          target_id, target_rev, suite_id, suite_rev, basis_id, parent_id, scope,
          mode, repeats, expected, manifest, comparison_sha, created_ms ON runs
        FOR EACH ROW EXECUTE FUNCTION test_lens_abort('FROZEN_MANIFEST')
        """
    )
    _run(
        """
        CREATE TRIGGER runs_closed BEFORE UPDATE ON runs
        FOR EACH ROW WHEN (OLD.state IN ('FINISHED','CANCELLED'))
        EXECUTE FUNCTION test_lens_abort('CLOSED_RUN')
        """
    )
    _run(
        """
        CREATE TABLE trials (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES runs(id),
          case_id TEXT NOT NULL,
          row_id TEXT NOT NULL,
          rep INTEGER NOT NULL CONSTRAINT trials_rep_check CHECK (rep BETWEEN 1 AND 10),
          state TEXT NOT NULL CONSTRAINT trials_state_check CHECK (state IN ('READY','RUNNING','DONE','CANCELLED')),
          epoch INTEGER NOT NULL DEFAULT 0 CONSTRAINT trials_epoch_check CHECK (epoch BETWEEN 0 AND 2),
          lease_until_ms BIGINT,
          verdict TEXT CONSTRAINT trials_verdict_check CHECK (verdict IN ('PASS','FAIL','UNKNOWN')),
          reason TEXT,
          result JSONB CHECK (result IS NULL OR jsonb_typeof(result) = 'object'),
          CONSTRAINT trials_run_case_row_rep_key UNIQUE (run_id, case_id, row_id, rep),
          CONSTRAINT trials_lease_check CHECK ((state = 'RUNNING') = (lease_until_ms IS NOT NULL)),
          CONSTRAINT trials_running_epoch_check CHECK (state <> 'RUNNING' OR epoch > 0),
          CONSTRAINT trials_terminal_verdict_check CHECK ((state IN ('DONE','CANCELLED')) = (verdict IS NOT NULL)),
          CONSTRAINT trials_terminal_result_check CHECK ((state IN ('DONE','CANCELLED')) = (result IS NOT NULL)),
          CONSTRAINT trials_cancelled_verdict_check CHECK (state <> 'CANCELLED' OR verdict = 'UNKNOWN'),
          CONSTRAINT trials_reason_check CHECK (verdict IS NULL OR verdict = 'PASS' OR reason IS NOT NULL)
        )
        """
    )
    _run("CREATE INDEX trials_ready ON trials(state, run_id, id)")
    _run("CREATE INDEX trials_due ON trials(lease_until_ms) WHERE state = 'RUNNING'")
    _run(
        """
        CREATE TRIGGER trial_closed BEFORE UPDATE ON trials
        FOR EACH ROW WHEN (OLD.state IN ('DONE','CANCELLED'))
        EXECUTE FUNCTION test_lens_abort('CLOSED_TRIAL')
        """
    )
    _run(
        """
        CREATE TRIGGER trial_new BEFORE INSERT ON trials
        FOR EACH ROW EXECUTE FUNCTION test_lens_trial_new()
        """
    )
    _run(
        """
        CREATE TABLE attempts (
          trial_id TEXT NOT NULL REFERENCES trials(id),
          epoch INTEGER NOT NULL CONSTRAINT attempts_epoch_check CHECK (epoch IN (1,2)),
          worker_id TEXT NOT NULL,
          state TEXT NOT NULL CONSTRAINT attempts_state_check CHECK (state IN ('ACTIVE','COMPLETED','EXPIRED','CANCELLED')),
          started_ms BIGINT NOT NULL,
          dispatched_ms BIGINT,
          ended_ms BIGINT,
          error_code TEXT,
          PRIMARY KEY (trial_id, epoch),
          CONSTRAINT attempts_ended_check CHECK ((state = 'ACTIVE') = (ended_ms IS NULL))
        )
        """
    )
    _run(
        "CREATE UNIQUE INDEX one_active_attempt ON attempts(trial_id) WHERE state = 'ACTIVE'"
    )
    _run(
        """
        CREATE TRIGGER attempt_closed BEFORE UPDATE ON attempts
        FOR EACH ROW WHEN (OLD.state <> 'ACTIVE')
        EXECUTE FUNCTION test_lens_abort('CLOSED_ATTEMPT')
        """
    )
    _run(
        """
        CREATE TRIGGER dispatch_once BEFORE UPDATE OF dispatched_ms ON attempts
        FOR EACH ROW WHEN (OLD.dispatched_ms IS NOT NULL AND NEW.dispatched_ms IS DISTINCT FROM OLD.dispatched_ms)
        EXECUTE FUNCTION test_lens_abort('ALREADY_DISPATCHED')
        """
    )
    _run(
        """
        CREATE TABLE artifacts (
          id TEXT PRIMARY KEY,
          trial_id TEXT NOT NULL,
          epoch INTEGER NOT NULL,
          step_id TEXT NOT NULL,
          media_type TEXT NOT NULL,
          object_key TEXT NOT NULL UNIQUE,
          sha256 TEXT NOT NULL CONSTRAINT artifacts_sha_check CHECK (length(sha256) = 64),
          bytes INTEGER NOT NULL CONSTRAINT artifacts_bytes_check CHECK (bytes BETWEEN 0 AND 10485760),
          created_ms BIGINT NOT NULL,
          CONSTRAINT artifacts_attempt_fkey FOREIGN KEY (trial_id, epoch)
            REFERENCES attempts(trial_id, epoch)
        )
        """
    )
    _run("CREATE INDEX artifact_trial ON artifacts(trial_id, epoch)")
    _run(
        """
        CREATE TABLE reports (
          run_id TEXT PRIMARY KEY REFERENCES runs(id),
          summary JSONB NOT NULL CHECK (jsonb_typeof(summary) = 'object'),
          test_md TEXT NOT NULL CHECK (length(test_md) > 0),
          analysis_md TEXT NOT NULL CHECK (length(analysis_md) > 0),
          created_ms BIGINT NOT NULL
        )
        """
    )
    _run(
        """
        CREATE TRIGGER report_ready BEFORE INSERT ON reports
        FOR EACH ROW EXECUTE FUNCTION test_lens_report_ready()
        """
    )
    _run(
        """
        CREATE TRIGGER report_required BEFORE UPDATE OF state ON runs
        FOR EACH ROW EXECUTE FUNCTION test_lens_report_required()
        """
    )
    _run(
        "CREATE TRIGGER immutable_reports BEFORE UPDATE ON reports "
        "FOR EACH ROW EXECUTE FUNCTION test_lens_abort('IMMUTABLE_REPORT')"
    )
    _run(
        "CREATE TRIGGER keep_reports BEFORE DELETE ON reports "
        "FOR EACH ROW EXECUTE FUNCTION test_lens_abort('IMMUTABLE_REPORT')"
    )


def downgrade() -> None:
    """Drop the v1 tables and restore the placeholder runs table."""
    _run("DROP TABLE IF EXISTS reports, artifacts, attempts, trials, runs, suites, targets CASCADE")
    _run(
        "DROP FUNCTION IF EXISTS test_lens_abort(), test_lens_trial_new(), "
        "test_lens_report_ready(), test_lens_report_required()"
    )
    _run("CREATE TYPE run_status AS ENUM ('pending', 'running', 'succeeded', 'failed')")
    _run(
        """
        CREATE TABLE runs (
          id UUID PRIMARY KEY,
          name VARCHAR(200) NOT NULL,
          status run_status NOT NULL DEFAULT 'pending',
          report_key VARCHAR(512),
          summary JSONB,
          error TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          started_at TIMESTAMPTZ,
          finished_at TIMESTAMPTZ
        )
        """
    )
