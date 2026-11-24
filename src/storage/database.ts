import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export type DB = Database.Database;

/**
 * Ordered schema migrations. Never edit a released migration; append a new one.
 * `PRAGMA user_version` records how many have been applied.
 */
export const MIGRATIONS: readonly string[] = [
  /* 1: initial schema */ `
  CREATE TABLE projects (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    repo_path    TEXT NOT NULL,
    config_path  TEXT NOT NULL,
    config_json  TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
  );

  CREATE TABLE tasks (
    project_id          TEXT NOT NULL REFERENCES projects(id),
    id                  TEXT NOT NULL,
    title               TEXT NOT NULL,
    objective           TEXT NOT NULL,
    scope_json          TEXT NOT NULL,
    out_of_scope_json   TEXT NOT NULL,
    acceptance_json     TEXT NOT NULL,
    verification_json   TEXT NOT NULL,
    dependencies_json   TEXT NOT NULL,
    limits_json         TEXT NOT NULL,
    spec_path           TEXT NOT NULL,
    spec_hash           TEXT NOT NULL,
    spec_content        TEXT NOT NULL,
    status              TEXT NOT NULL CHECK (status IN
                          ('PENDING','READY','IN_PROGRESS','AWAITING_REVIEW','COMPLETED','BLOCKED')),
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL,
    PRIMARY KEY (project_id, id)
  );

  CREATE TABLE runs (
    id                 TEXT PRIMARY KEY,
    project_id         TEXT NOT NULL,
    task_id            TEXT NOT NULL,
    attempt            INTEGER NOT NULL,
    task_spec_hash     TEXT NOT NULL,
    task_spec_content  TEXT NOT NULL,
    claude_session_id  TEXT,
    status             TEXT NOT NULL CHECK (status IN
                         ('CREATED','STARTING','RUNNING','STOPPING','SUCCEEDED','FAILED','CANCELLED','TIMED_OUT','INTERRUPTED')),
    stop_reason        TEXT CHECK (stop_reason IS NULL OR stop_reason IN ('USER','TIMEOUT','SHUTDOWN')),
    workspace_path     TEXT,
    branch_name        TEXT,
    base_commit        TEXT,
    pid                INTEGER,
    timeout_seconds    INTEGER NOT NULL,
    created_at         TEXT NOT NULL,
    started_at         TEXT,
    ended_at           TEXT,
    updated_at         TEXT NOT NULL,
    exit_code          INTEGER,
    signal             TEXT,
    error_code         TEXT,
    error_message      TEXT,
    FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, id),
    UNIQUE (project_id, task_id, attempt)
  );
  -- At most one active run per project, enforced by the database itself (race-proof).
  CREATE UNIQUE INDEX runs_one_active_per_project ON runs(project_id)
    WHERE status IN ('CREATED','STARTING','RUNNING','STOPPING');
  CREATE INDEX runs_by_task ON runs(project_id, task_id, created_at);
  CREATE INDEX runs_by_created ON runs(created_at);

  CREATE TABLE events (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id        TEXT NOT NULL REFERENCES runs(id),
    sequence      INTEGER NOT NULL CHECK (sequence > 0),
    timestamp     TEXT NOT NULL,
    type          TEXT NOT NULL,
    payload_json  TEXT NOT NULL,
    UNIQUE (run_id, sequence)
  );
  CREATE TRIGGER events_append_only_update BEFORE UPDATE ON events
    BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
  CREATE TRIGGER events_append_only_delete BEFORE DELETE ON events
    BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;

  CREATE TABLE run_changes (
    run_id          TEXT PRIMARY KEY REFERENCES runs(id),
    base_commit     TEXT NOT NULL,
    head_commit     TEXT,
    files_json      TEXT NOT NULL,
    diff            TEXT NOT NULL,
    diff_truncated  INTEGER NOT NULL,
    collected_at    TEXT NOT NULL
  );
  `,
  /* 2: human operator decisions (Phase 2) */ `
  CREATE TABLE operator_actions (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id    TEXT NOT NULL,
    task_id       TEXT NOT NULL,
    run_id        TEXT REFERENCES runs(id),
    kind          TEXT NOT NULL CHECK (kind IN ('APPROVE','REOPEN','NOTE','CRITERION_MARK')),
    actor         TEXT NOT NULL CHECK (actor IN ('cli','dashboard','api')),
    payload_json  TEXT NOT NULL,
    created_at    TEXT NOT NULL,
    FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, id)
  );
  CREATE INDEX operator_actions_by_task ON operator_actions(project_id, task_id, id);
  CREATE TRIGGER operator_actions_append_only_update BEFORE UPDATE ON operator_actions
    BEGIN SELECT RAISE(ABORT, 'operator actions are append-only'); END;
  CREATE TRIGGER operator_actions_append_only_delete BEFORE DELETE ON operator_actions
    BEGIN SELECT RAISE(ABORT, 'operator actions are append-only'); END;
  `,
  /* 3: GPT Supervisor (Phase 3). Budget accounting lives in a separate per-user ledger file. */ `
  ALTER TABLE run_changes ADD COLUMN tree_hash TEXT;

  CREATE TABLE check_results (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id     TEXT NOT NULL,
    run_id       TEXT NOT NULL REFERENCES runs(id),
    name         TEXT NOT NULL,
    kind         TEXT NOT NULL,
    status       TEXT NOT NULL CHECK (status IN ('PASS','FAIL','NOT_RUN','UNKNOWN')),
    detail       TEXT NOT NULL,
    exit_code    INTEGER,
    duration_ms  INTEGER,
    output_tail  TEXT,
    command_json TEXT,
    tree_hash    TEXT,
    actor        TEXT NOT NULL,
    created_at   TEXT NOT NULL
  );
  CREATE INDEX check_results_by_run ON check_results(run_id, id);

  CREATE TABLE review_snapshots (
    id                  TEXT PRIMARY KEY,
    kind                TEXT NOT NULL CHECK (kind IN ('REVIEW','ASK','PROPOSE')),
    project_id          TEXT NOT NULL,
    task_id             TEXT NOT NULL,
    run_id              TEXT REFERENCES runs(id),
    evidence_hash       TEXT NOT NULL,
    spec_hash           TEXT NOT NULL,
    worktree_tree_hash  TEXT,
    payload_json        TEXT NOT NULL,
    manifest_json       TEXT NOT NULL,
    input_tokens        INTEGER NOT NULL,
    created_at          TEXT NOT NULL
  );

  CREATE TABLE review_requests (
    id               TEXT PRIMARY KEY,
    kind             TEXT NOT NULL CHECK (kind IN ('REVIEW','ASK','PROPOSE')),
    project_id       TEXT NOT NULL,
    task_id          TEXT NOT NULL,
    run_id           TEXT REFERENCES runs(id),
    snapshot_id      TEXT REFERENCES review_snapshots(id),
    idempotency_key  TEXT NOT NULL UNIQUE,
    provider         TEXT NOT NULL,
    mode             TEXT,
    model            TEXT,
    status           TEXT NOT NULL CHECK (status IN
                       ('QUEUED','PREPARING','RUNNING','COMPLETED','FAILED','CANCELLED','STALE','BLOCKED')),
    block_reason     TEXT,
    block_detail     TEXT,
    reservation_id   TEXT,
    actor            TEXT NOT NULL,
    human_input      TEXT,
    prompt_version   TEXT NOT NULL,
    schema_version   TEXT NOT NULL,
    policy_version   TEXT NOT NULL,
    error_code       TEXT,
    error_message    TEXT,
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL,
    FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, id)
  );
  CREATE INDEX review_requests_by_run ON review_requests(run_id, created_at);
  CREATE INDEX review_requests_by_task ON review_requests(project_id, task_id, created_at);

  CREATE TABLE review_results (
    request_id          TEXT PRIMARY KEY REFERENCES review_requests(id),
    verdict             TEXT,
    output_json         TEXT NOT NULL,
    validation_json     TEXT NOT NULL,
    usage_json          TEXT,
    provider_request_id TEXT,
    response_status     TEXT,
    reserved_usd        REAL,
    estimated_used_usd  REAL,
    created_at          TEXT NOT NULL
  );

  CREATE TABLE review_events (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id   TEXT NOT NULL REFERENCES review_requests(id),
    type         TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at   TEXT NOT NULL
  );

  CREATE TABLE supervisor_messages (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id  TEXT REFERENCES review_requests(id),
    project_id  TEXT NOT NULL,
    task_id     TEXT NOT NULL,
    run_id      TEXT,
    role        TEXT NOT NULL CHECK (role IN ('human','supervisor')),
    content     TEXT NOT NULL,
    created_at  TEXT NOT NULL
  );

  CREATE TABLE plan_drafts (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id      TEXT NOT NULL UNIQUE REFERENCES review_requests(id),
    project_id      TEXT NOT NULL,
    task_id         TEXT NOT NULL,
    base_spec_hash  TEXT NOT NULL,
    draft_json      TEXT NOT NULL,
    created_at      TEXT NOT NULL
  );

  CREATE TRIGGER check_results_no_update BEFORE UPDATE ON check_results BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER check_results_no_delete BEFORE DELETE ON check_results BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER review_snapshots_no_update BEFORE UPDATE ON review_snapshots BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER review_snapshots_no_delete BEFORE DELETE ON review_snapshots BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER review_results_no_update BEFORE UPDATE ON review_results BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER review_results_no_delete BEFORE DELETE ON review_results BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER review_events_no_update BEFORE UPDATE ON review_events BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER review_events_no_delete BEFORE DELETE ON review_events BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER supervisor_messages_no_update BEFORE UPDATE ON supervisor_messages BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER supervisor_messages_no_delete BEFORE DELETE ON supervisor_messages BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER plan_drafts_no_update BEFORE UPDATE ON plan_drafts BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER plan_drafts_no_delete BEFORE DELETE ON plan_drafts BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER review_requests_no_delete BEFORE DELETE ON review_requests BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  `,
  /* 4: Phase 4 supervised automation (additive only). */ `
  CREATE TABLE automation_plans (
    id                   TEXT PRIMARY KEY,
    project_id           TEXT NOT NULL REFERENCES projects(id),
    mode                 TEXT NOT NULL CHECK (mode IN ('OFF','GUIDED','DELEGATED')),
    status               TEXT NOT NULL CHECK (status IN ('DRAFT','READY','RUNNING','WAITING_REVIEW','WAITING_CONSENT',
                           'WAITING_APPROVAL','WAITING_PROMOTION','WAITING_BUDGET','NEEDS_HUMAN','PAUSING','PAUSED',
                           'COMPLETED','CANCELLED','FAILED')),
    version              INTEGER NOT NULL,
    policy_version       TEXT NOT NULL,
    initial_base_commit  TEXT NOT NULL,
    limits_json          TEXT NOT NULL,
    wait_reason          TEXT,
    wait_detail          TEXT,
    delegation_id        TEXT,
    created_by           TEXT NOT NULL,
    created_at           TEXT NOT NULL,
    updated_at           TEXT NOT NULL
  );
  -- One active plan per project (drafts and finished plans do not count).
  CREATE UNIQUE INDEX automation_one_active_plan ON automation_plans(project_id)
    WHERE status NOT IN ('DRAFT','COMPLETED','CANCELLED','FAILED');
  CREATE TRIGGER automation_plans_no_delete BEFORE DELETE ON automation_plans BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER automation_plans_terminal BEFORE UPDATE ON automation_plans
    WHEN OLD.status IN ('COMPLETED','CANCELLED','FAILED') BEGIN SELECT RAISE(ABORT, 'plan is terminal'); END;

  CREATE TABLE automation_plan_tasks (
    plan_id    TEXT NOT NULL REFERENCES automation_plans(id),
    task_id    TEXT NOT NULL,
    ordinal    INTEGER NOT NULL,
    spec_hash  TEXT NOT NULL,
    PRIMARY KEY (plan_id, task_id),
    UNIQUE (plan_id, ordinal)
  );

  CREATE TABLE automation_steps (
    id               TEXT PRIMARY KEY,
    plan_id          TEXT NOT NULL REFERENCES automation_plans(id),
    task_id          TEXT NOT NULL,
    step_type        TEXT NOT NULL CHECK (step_type IN ('RUN','CHECKS','SNAPSHOT','REVIEW','FIX','PROMOTION')),
    run_id           TEXT REFERENCES runs(id),
    review_id        TEXT REFERENCES review_requests(id),
    source_candidate TEXT,
    detail_json      TEXT NOT NULL,
    idempotency_key  TEXT NOT NULL UNIQUE,
    created_at       TEXT NOT NULL
  );
  -- A run / review belongs to at most one RUN / REVIEW step (single ownership).
  CREATE UNIQUE INDEX automation_steps_run_owner ON automation_steps(run_id) WHERE step_type = 'RUN';
  CREATE UNIQUE INDEX automation_steps_review_owner ON automation_steps(review_id) WHERE step_type = 'REVIEW';
  CREATE INDEX automation_steps_by_plan ON automation_steps(plan_id, created_at);

  CREATE TABLE automation_transitions (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    plan_id      TEXT NOT NULL REFERENCES automation_plans(id),
    from_status  TEXT NOT NULL,
    to_status    TEXT NOT NULL,
    reason_code  TEXT,
    actor        TEXT NOT NULL,
    detail_json  TEXT NOT NULL,
    created_at   TEXT NOT NULL
  );

  CREATE TABLE automation_delegations (
    consent_id         TEXT PRIMARY KEY,
    plan_id            TEXT NOT NULL UNIQUE REFERENCES automation_plans(id),
    project_id         TEXT NOT NULL,
    policy_version     TEXT NOT NULL,
    policy_hash        TEXT NOT NULL,
    scope_json         TEXT NOT NULL,
    allowed_paths_json TEXT NOT NULL,
    max_bytes          INTEGER NOT NULL,
    expires_at         TEXT NOT NULL,
    revoked_at         TEXT,
    revoked_by         TEXT,
    confirmed_by       TEXT NOT NULL,
    confirmation_text  TEXT NOT NULL,
    created_at         TEXT NOT NULL
  );
  CREATE UNIQUE INDEX automation_one_delegation_per_project ON automation_delegations(project_id)
    WHERE revoked_at IS NULL;
  CREATE TRIGGER automation_delegations_no_delete BEFORE DELETE ON automation_delegations BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER automation_delegations_revoke_once BEFORE UPDATE ON automation_delegations
    WHEN OLD.revoked_at IS NOT NULL OR NEW.scope_json <> OLD.scope_json OR NEW.policy_hash <> OLD.policy_hash
      OR NEW.expires_at <> OLD.expires_at
    BEGIN SELECT RAISE(ABORT, 'delegations can only be revoked once'); END;

  CREATE TABLE automation_fix_instructions (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    plan_id          TEXT NOT NULL REFERENCES automation_plans(id),
    task_id          TEXT NOT NULL,
    source_run_id    TEXT NOT NULL REFERENCES runs(id),
    target_run_id    TEXT NOT NULL UNIQUE REFERENCES runs(id),
    review_id        TEXT NOT NULL REFERENCES review_requests(id),
    instruction_hash TEXT NOT NULL,
    content          TEXT NOT NULL,
    candidate_commit TEXT NOT NULL,
    created_at       TEXT NOT NULL
  );

  CREATE TABLE candidate_snapshots (
    run_id            TEXT PRIMARY KEY REFERENCES runs(id),
    plan_id           TEXT NOT NULL REFERENCES automation_plans(id),
    task_id           TEXT NOT NULL,
    base_commit       TEXT NOT NULL,
    candidate_commit  TEXT NOT NULL,
    tree_hash         TEXT NOT NULL,
    ref_name          TEXT NOT NULL UNIQUE,
    parent_candidate  TEXT,
    files_json        TEXT NOT NULL,
    created_at        TEXT NOT NULL
  );

  CREATE TABLE candidate_promotions (
    id                     INTEGER PRIMARY KEY AUTOINCREMENT,
    plan_id                TEXT NOT NULL REFERENCES automation_plans(id),
    project_id             TEXT NOT NULL,
    task_id                TEXT NOT NULL,
    candidate_commit       TEXT NOT NULL,
    previous_approved_tip  TEXT,
    new_approved_tip       TEXT NOT NULL,
    actor                  TEXT NOT NULL,
    created_at             TEXT NOT NULL,
    UNIQUE (plan_id, task_id)
  );

  CREATE TABLE automation_events (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    plan_id       TEXT NOT NULL REFERENCES automation_plans(id),
    sequence      INTEGER NOT NULL CHECK (sequence > 0),
    type          TEXT NOT NULL,
    payload_json  TEXT NOT NULL,
    created_at    TEXT NOT NULL,
    UNIQUE (plan_id, sequence)
  );

  CREATE TABLE automation_commands (
    idempotency_key  TEXT PRIMARY KEY,
    plan_id          TEXT NOT NULL,
    command          TEXT NOT NULL,
    result_json      TEXT NOT NULL,
    created_at       TEXT NOT NULL
  );

  CREATE TRIGGER automation_plan_tasks_no_update BEFORE UPDATE ON automation_plan_tasks BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER automation_plan_tasks_no_delete BEFORE DELETE ON automation_plan_tasks BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER automation_steps_no_update BEFORE UPDATE ON automation_steps BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER automation_steps_no_delete BEFORE DELETE ON automation_steps BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER automation_transitions_no_update BEFORE UPDATE ON automation_transitions BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER automation_transitions_no_delete BEFORE DELETE ON automation_transitions BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER automation_fix_no_update BEFORE UPDATE ON automation_fix_instructions BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER automation_fix_no_delete BEFORE DELETE ON automation_fix_instructions BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER candidate_snapshots_no_update BEFORE UPDATE ON candidate_snapshots BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER candidate_snapshots_no_delete BEFORE DELETE ON candidate_snapshots BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER candidate_promotions_no_update BEFORE UPDATE ON candidate_promotions BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER candidate_promotions_no_delete BEFORE DELETE ON candidate_promotions BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER automation_events_no_update BEFORE UPDATE ON automation_events BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER automation_events_no_delete BEFORE DELETE ON automation_events BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER automation_commands_no_update BEFORE UPDATE ON automation_commands BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER automation_commands_no_delete BEFORE DELETE ON automation_commands BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  `,
  /* 5: Phase 5 reliability / operations (append-only audit) */ `
  CREATE TABLE operations_incidents (
    id           TEXT PRIMARY KEY,
    kind         TEXT NOT NULL,
    severity     TEXT NOT NULL CHECK (severity IN ('INFO','WARN','BLOCK')),
    subject      TEXT,
    detail_json  TEXT NOT NULL,
    dedupe_key   TEXT UNIQUE,
    created_at   TEXT NOT NULL
  );
  CREATE INDEX operations_incidents_by_time ON operations_incidents(created_at);
  CREATE TRIGGER operations_incidents_no_update BEFORE UPDATE ON operations_incidents BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER operations_incidents_no_delete BEFORE DELETE ON operations_incidents BEGIN SELECT RAISE(ABORT, 'append-only'); END;

  CREATE TABLE operations_incident_resolutions (
    incident_id  TEXT PRIMARY KEY REFERENCES operations_incidents(id),
    resolution   TEXT NOT NULL CHECK (resolution IN ('ACKNOWLEDGED','RESOLVED','ACCEPTED_RISK')),
    actor        TEXT NOT NULL,
    note         TEXT,
    created_at   TEXT NOT NULL
  );
  CREATE TRIGGER incident_resolutions_no_update BEFORE UPDATE ON operations_incident_resolutions BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER incident_resolutions_no_delete BEFORE DELETE ON operations_incident_resolutions BEGIN SELECT RAISE(ABORT, 'append-only'); END;

  CREATE TABLE operations_audit (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    action       TEXT NOT NULL,
    actor        TEXT NOT NULL,
    subject      TEXT,
    detail_json  TEXT NOT NULL,
    created_at   TEXT NOT NULL
  );
  CREATE TRIGGER operations_audit_no_update BEFORE UPDATE ON operations_audit BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER operations_audit_no_delete BEFORE DELETE ON operations_audit BEGIN SELECT RAISE(ABORT, 'append-only'); END;

  CREATE TABLE backup_manifests (
    id             TEXT PRIMARY KEY,
    path           TEXT NOT NULL,
    status         TEXT NOT NULL CHECK (status IN ('CREATING','CREATED','VERIFIED','FAILED')),
    manifest_json  TEXT,
    manifest_sha   TEXT,
    idempotency_key TEXT UNIQUE,
    actor          TEXT NOT NULL,
    detail         TEXT,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL
  );
  CREATE TRIGGER backup_manifests_no_delete BEFORE DELETE ON backup_manifests BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER backup_manifests_transitions BEFORE UPDATE ON backup_manifests
    WHEN NOT (
      (OLD.status = 'CREATING' AND NEW.status IN ('CREATED','FAILED')) OR
      (OLD.status = 'CREATED' AND NEW.status IN ('VERIFIED','FAILED')) OR
      (OLD.status = 'VERIFIED' AND NEW.status IN ('VERIFIED','FAILED'))
    ) OR NEW.id <> OLD.id OR NEW.created_at <> OLD.created_at
      OR (OLD.manifest_sha IS NOT NULL AND NEW.manifest_sha IS NOT OLD.manifest_sha)
    BEGIN SELECT RAISE(ABORT, 'invalid backup manifest transition'); END;

  CREATE TABLE execution_resources (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id       TEXT,
    kind         TEXT NOT NULL CHECK (kind IN ('PREFLIGHT','SAMPLE','WARNING','LIMIT_EXCEEDED')),
    metrics_json TEXT NOT NULL,
    created_at   TEXT NOT NULL
  );
  CREATE INDEX execution_resources_by_run ON execution_resources(run_id, id);
  CREATE TRIGGER execution_resources_no_update BEFORE UPDATE ON execution_resources BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER execution_resources_no_delete BEFORE DELETE ON execution_resources BEGIN SELECT RAISE(ABORT, 'append-only'); END;

  CREATE TABLE isolation_attestations (
    run_id       TEXT PRIMARY KEY,
    profile      TEXT NOT NULL CHECK (profile IN ('HOST_RESTRICTED','ISOLATED')),
    adapter      TEXT NOT NULL,
    verified     INTEGER NOT NULL CHECK (verified IN (0,1)),
    policy_json  TEXT NOT NULL,
    created_at   TEXT NOT NULL
  );
  CREATE TRIGGER isolation_attestations_no_update BEFORE UPDATE ON isolation_attestations BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER isolation_attestations_no_delete BEFORE DELETE ON isolation_attestations BEGIN SELECT RAISE(ABORT, 'append-only'); END;

  CREATE TABLE run_processes (
    run_id         TEXT PRIMARY KEY,
    pid            INTEGER NOT NULL,
    started_at_ms  INTEGER,
    group_id       TEXT,
    containment    TEXT NOT NULL,
    platform       TEXT NOT NULL,
    created_at     TEXT NOT NULL
  );
  CREATE TRIGGER run_processes_no_update BEFORE UPDATE ON run_processes BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER run_processes_no_delete BEFORE DELETE ON run_processes BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  `,
  /* 6: DC-V2-04 explicit checkpoint-based resume (additive only). */ `
  CREATE TABLE run_resumes (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    source_run_id      TEXT NOT NULL UNIQUE REFERENCES runs(id),
    new_run_id         TEXT NOT NULL UNIQUE REFERENCES runs(id),
    checkpoint_commit  TEXT NOT NULL,
    checkpoint_tree    TEXT NOT NULL,
    ref_name           TEXT NOT NULL UNIQUE,
    files_changed      INTEGER NOT NULL,
    confirmed_by       TEXT NOT NULL,
    created_at         TEXT NOT NULL
  );
  CREATE INDEX run_resumes_by_new_run ON run_resumes(new_run_id);
  CREATE TRIGGER run_resumes_no_update BEFORE UPDATE ON run_resumes BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER run_resumes_no_delete BEFORE DELETE ON run_resumes BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  `,
  /* 7: DC-V2-05 independent deterministic verification (additive only). */ `
  CREATE TABLE verification_checkpoints (
    run_id             TEXT PRIMARY KEY REFERENCES runs(id),
    checkpoint_commit  TEXT NOT NULL,
    checkpoint_tree    TEXT NOT NULL,
    ref_name           TEXT NOT NULL UNIQUE,
    files_changed      INTEGER NOT NULL,
    created_at         TEXT NOT NULL
  );
  CREATE TRIGGER verification_checkpoints_no_update BEFORE UPDATE ON verification_checkpoints BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER verification_checkpoints_no_delete BEFORE DELETE ON verification_checkpoints BEGIN SELECT RAISE(ABORT, 'append-only'); END;

  -- One append-only report per attempt; at most one RUNNING row per run enforces single-flight
  -- (a second concurrent independent verification of the same run fails on this index, not on
  -- an in-memory lock, so it holds across separate CLI processes).
  CREATE TABLE independent_verifications (
    id                 TEXT PRIMARY KEY,
    run_id             TEXT NOT NULL REFERENCES runs(id),
    status             TEXT NOT NULL CHECK (status IN ('RUNNING','PASS','FAIL','BLOCKED','INCONCLUSIVE')),
    fingerprint        TEXT NOT NULL,
    checkpoint_commit  TEXT,
    checkpoint_tree    TEXT,
    policy_version     TEXT NOT NULL,
    policy_hash        TEXT,
    commands_json      TEXT,
    checks_json        TEXT,
    block_reason       TEXT,
    block_detail       TEXT,
    actor              TEXT NOT NULL,
    started_at         TEXT NOT NULL,
    ended_at           TEXT,
    duration_ms        INTEGER,
    created_at         TEXT NOT NULL,
    updated_at         TEXT NOT NULL
  );
  CREATE UNIQUE INDEX independent_verifications_one_active_per_run ON independent_verifications(run_id)
    WHERE status = 'RUNNING';
  CREATE INDEX independent_verifications_by_run ON independent_verifications(run_id, created_at);
  CREATE TRIGGER independent_verifications_no_delete BEFORE DELETE ON independent_verifications BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  -- The only allowed update is RUNNING -> a terminal status, recording the same attempt's identity.
  CREATE TRIGGER independent_verifications_terminal BEFORE UPDATE ON independent_verifications
    WHEN OLD.status <> 'RUNNING'
      OR NEW.id <> OLD.id OR NEW.run_id <> OLD.run_id OR NEW.fingerprint <> OLD.fingerprint
      OR NEW.actor <> OLD.actor OR NEW.started_at <> OLD.started_at OR NEW.created_at <> OLD.created_at
    BEGIN SELECT RAISE(ABORT, 'invalid independent verification transition'); END;
  `,
  /* 8: DC-V2-06 project-scoped GPT chat (additive only; independent of review_requests/review_snapshots
     so their kind CHECK constraints — REVIEW/ASK/PROPOSE — stay untouched). Keyed by project only, so
     it works with zero tasks. */ `
  CREATE TABLE project_chat_requests (
    id               TEXT PRIMARY KEY,
    project_id       TEXT NOT NULL REFERENCES projects(id),
    idempotency_key  TEXT NOT NULL UNIQUE,
    manifest_hash    TEXT NOT NULL,
    provider         TEXT NOT NULL,
    mode             TEXT,
    model            TEXT,
    status           TEXT NOT NULL CHECK (status IN
                       ('QUEUED','PREPARING','RUNNING','COMPLETED','FAILED','CANCELLED','BLOCKED')),
    block_reason     TEXT,
    block_detail     TEXT,
    reservation_id   TEXT,
    actor            TEXT NOT NULL,
    human_input      TEXT,
    provider_request_id TEXT,
    reserved_usd     REAL,
    estimated_used_usd REAL,
    error_code       TEXT,
    error_message    TEXT,
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL
  );
  CREATE INDEX project_chat_requests_by_project ON project_chat_requests(project_id, created_at);
  CREATE TRIGGER project_chat_requests_no_delete BEFORE DELETE ON project_chat_requests
    BEGIN SELECT RAISE(ABORT, 'append-only'); END;

  CREATE TABLE project_chat_messages (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id  TEXT NOT NULL REFERENCES projects(id),
    request_id  TEXT REFERENCES project_chat_requests(id),
    role        TEXT NOT NULL CHECK (role IN ('human','assistant')),
    content     TEXT NOT NULL,
    created_at  TEXT NOT NULL
  );
  CREATE INDEX project_chat_messages_by_project ON project_chat_messages(project_id, id);
  CREATE TRIGGER project_chat_messages_no_update BEFORE UPDATE ON project_chat_messages
    BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER project_chat_messages_no_delete BEFORE DELETE ON project_chat_messages
    BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  `,
  /* 9: DC-V2-07 immutable project planning, no execution authorization. */ `
  ALTER TABLE project_chat_requests ADD COLUMN intent TEXT NOT NULL DEFAULT 'CHAT' CHECK (intent IN ('CHAT','PLAN'));
  CREATE TABLE project_plans (
    id TEXT PRIMARY KEY REFERENCES project_chat_requests(id),
    project_id TEXT NOT NULL REFERENCES projects(id),
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL,
    approved_at TEXT,
    approved_by TEXT,
    CHECK ((approved_at IS NULL) = (approved_by IS NULL))
  );
  CREATE INDEX project_plans_by_project ON project_plans(project_id, created_at);
  CREATE TRIGGER project_plans_no_delete BEFORE DELETE ON project_plans
    BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER project_plans_immutable BEFORE UPDATE ON project_plans
    WHEN OLD.approved_at IS NOT NULL OR NEW.approved_at IS NULL OR NEW.id <> OLD.id
      OR NEW.project_id <> OLD.project_id OR NEW.payload <> OLD.payload OR NEW.created_at <> OLD.created_at
    BEGIN SELECT RAISE(ABORT, 'immutable plan'); END;
  `,
  // v10: preserve serial mode for every legacy run; only explicit reservations share a project.
  `
  ALTER TABLE runs ADD COLUMN parallel_reservation TEXT CHECK (parallel_reservation IS NULL OR json_valid(parallel_reservation));
  DROP INDEX runs_one_active_per_project;
  CREATE UNIQUE INDEX runs_one_active_per_task ON runs(project_id, task_id)
    WHERE status IN ('CREATED','STARTING','RUNNING','STOPPING');
  CREATE TRIGGER runs_parallel_admission BEFORE INSERT ON runs
    WHEN NEW.status IN ('CREATED','STARTING','RUNNING','STOPPING') AND EXISTS (
      SELECT 1 FROM runs r WHERE r.status IN ('CREATED','STARTING','RUNNING','STOPPING') AND (
        (r.project_id = NEW.project_id AND (r.parallel_reservation IS NULL OR NEW.parallel_reservation IS NULL)) OR
        (r.project_id <> NEW.project_id AND (r.parallel_reservation IS NOT NULL OR NEW.parallel_reservation IS NOT NULL))
      )
    )
    BEGIN SELECT RAISE(ABORT, 'UNIQUE active run admission'); END;
  CREATE TRIGGER runs_parallel_capacity BEFORE INSERT ON runs
    WHEN NEW.parallel_reservation IS NOT NULL AND NEW.status IN ('CREATED','STARTING','RUNNING','STOPPING')
      AND (SELECT count(*) FROM runs WHERE status IN ('CREATED','STARTING','RUNNING','STOPPING')) >= 2
    BEGIN SELECT RAISE(ABORT, 'UNIQUE parallel capacity'); END;
  CREATE TRIGGER runs_no_terminal_reactivation BEFORE UPDATE OF status ON runs
    WHEN OLD.status IN ('SUCCEEDED','FAILED','CANCELLED','TIMED_OUT','INTERRUPTED')
      AND NEW.status IN ('CREATED','STARTING','RUNNING','STOPPING')
    BEGIN SELECT RAISE(ABORT, 'terminal run cannot reactivate'); END;
  CREATE TRIGGER runs_parallel_immutable BEFORE UPDATE OF parallel_reservation ON runs
    WHEN NEW.parallel_reservation IS NOT OLD.parallel_reservation
    BEGIN SELECT RAISE(ABORT, 'immutable parallel reservation'); END;
  `,
  // v11: one explicit execution approval per immutable project plan; at most one active globally.
  `
  CREATE TABLE project_plan_executions (
    plan_id TEXT PRIMARY KEY REFERENCES project_plans(id),
    project_id TEXT NOT NULL REFERENCES projects(id),
    status TEXT NOT NULL CHECK (status IN ('RUNNING','AWAITING_REVIEW','NEEDS_HUMAN','INTERRUPTED')),
    payload TEXT NOT NULL CHECK (json_valid(payload))
  );
  CREATE UNIQUE INDEX project_plan_execution_slot ON project_plan_executions(status) WHERE status='RUNNING';
  CREATE TRIGGER project_plan_execution_no_delete BEFORE DELETE ON project_plan_executions
    BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER project_plan_execution_terminal BEFORE UPDATE ON project_plan_executions
    WHEN OLD.status <> 'RUNNING' OR NEW.plan_id <> OLD.plan_id OR NEW.project_id <> OLD.project_id
    BEGIN SELECT RAISE(ABORT, 'immutable terminal execution'); END;
  `,
];

export type OpenOptions = { readonly?: boolean; busyTimeoutMs?: number };

export function openDatabase(dbPath: string, options: OpenOptions = {}): DB {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath, { readonly: options.readonly ?? false });
  try {
    db.pragma(`busy_timeout = ${options.busyTimeoutMs ?? 5000}`);
    // Refuse a newer schema before touching the file at all (not even the journal mode).
    if (schemaVersion(db) > MIGRATIONS.length) {
      throw new Error(
        `Database schema version ${schemaVersion(db)} is newer than this DevControl build supports (${MIGRATIONS.length})`,
      );
    }
  } catch (err) {
    db.close();
    throw err;
  }
  db.pragma('foreign_keys = ON');
  if (!options.readonly) {
    // WAL lets the CLI read while the daemon writes.
    if (dbPath !== ':memory:') db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    try {
      if (dbPath !== ':memory:') snapshotBeforeMigration(db, dbPath);
      migrate(db);
    } catch (err) {
      db.close(); // a failed migration rolled back; the original file stays usable
      throw err;
    }
  }
  return db;
}

/**
 * Migrations are up-only: before upgrading an existing database, keep a consistent copy
 * (`VACUUM INTO`, never a raw file copy of a WAL database) next to it. A failed migration
 * rolls back its transaction, so the original stays usable and the daemon refuses to start.
 */
function snapshotBeforeMigration(db: DB, dbPath: string): void {
  const current = schemaVersion(db);
  if (current === 0 || current >= MIGRATIONS.length) return;
  const target = `${dbPath}.pre-v${MIGRATIONS.length}.bak`;
  if (fs.existsSync(target)) return;
  db.prepare('VACUUM INTO ?').run(target);
}

export function schemaVersion(db: DB): number {
  return db.pragma('user_version', { simple: true }) as number;
}

export function migrate(db: DB): void {
  const run = db.transaction(() => {
    const current = schemaVersion(db);
    if (current > MIGRATIONS.length) {
      throw new Error(
        `Database schema version ${current} is newer than this DevControl build supports (${MIGRATIONS.length})`,
      );
    }
    for (let v = current; v < MIGRATIONS.length; v++) {
      db.exec(MIGRATIONS[v] as string);
      db.pragma(`user_version = ${v + 1}`);
    }
  });
  run.immediate();
}

export function isUniqueViolation(err: unknown, indexOrColumns?: string): boolean {
  const e = err as { code?: string; message?: string };
  if (e?.code !== 'SQLITE_CONSTRAINT_UNIQUE' && e?.code !== 'SQLITE_CONSTRAINT_PRIMARYKEY') return false;
  return indexOrColumns ? (e.message ?? '').includes(indexOrColumns) : true;
}

/** Runs `fn` in a BEGIN IMMEDIATE transaction (nested calls become savepoints). */
export function immediate<T>(db: DB, fn: () => T): T {
  return db.transaction(fn).immediate();
}
