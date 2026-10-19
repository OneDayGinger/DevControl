import crypto from 'node:crypto';
import {
  AUTOMATION_POLICY_VERSION,
  type AutomationMode,
  type AutomationPlan,
  type AutomationStep,
  type CandidateSnapshot,
  type Delegation,
  type DelegationScope,
  type PlanLimits,
  type PlanStatus,
  planStateMachine,
  type StepType,
  type WaitReason,
} from '../automation/domain.js';
import { ConflictError, NotFoundError } from '../util/errors.js';
import { redactString, redactValue } from '../util/redact.js';
import { isoNow, type Clock, systemClock } from '../util/time.js';
import { immediate, isUniqueViolation, type DB } from './database.js';

type Row = Record<string, string | number | null>;
const s = (v: string | number | null | undefined) => (v === null || v === undefined ? undefined : String(v));

export type AutomationEvent = {
  planId: string;
  sequence: number;
  type: string;
  payload: unknown;
  createdAt: string;
};

export class AutomationRepository {
  private readonly listeners = new Set<(planId: string) => void>();

  constructor(
    private readonly db: DB,
    private readonly clock: Clock = systemClock,
  ) {}

  /** In-process wake-up for plan SSE streams. */
  onEvent(listener: (planId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ---------------------------------------------------------------- plans
  createPlan(p: {
    projectId: string;
    mode: AutomationMode;
    initialBaseCommit: string;
    limits: PlanLimits;
    tasks: { taskId: string; specHash: string }[];
    createdBy: string;
  }): AutomationPlan {
    const id = `plan_${crypto.randomUUID()}`;
    const now = isoNow(this.clock);
    immediate(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO automation_plans (id, project_id, mode, status, version, policy_version, initial_base_commit,
             limits_json, created_by, created_at, updated_at) VALUES (?, ?, ?, 'DRAFT', 1, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, p.projectId, p.mode, AUTOMATION_POLICY_VERSION, p.initialBaseCommit, JSON.stringify(p.limits), p.createdBy, now, now);
      const ins = this.db.prepare('INSERT INTO automation_plan_tasks (plan_id, task_id, ordinal, spec_hash) VALUES (?, ?, ?, ?)');
      p.tasks.forEach((t, i) => ins.run(id, t.taskId, i, t.specHash));
      this.appendEvent(id, 'PLAN_CREATED', { mode: p.mode, tasks: p.tasks, limits: p.limits, actor: p.createdBy });
    });
    return this.requirePlan(id);
  } // prettier-ignore

  getPlan(id: string): AutomationPlan | undefined {
    const r = this.db.prepare('SELECT * FROM automation_plans WHERE id = ?').get(id) as Row | undefined;
    if (!r) return undefined;
    const tasks = (
      this.db
        .prepare('SELECT * FROM automation_plan_tasks WHERE plan_id = ? ORDER BY ordinal')
        .all(id) as Row[]
    ).map((t) => ({ taskId: String(t.task_id), ordinal: Number(t.ordinal), specHash: String(t.spec_hash) }));
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      mode: r.mode as AutomationMode,
      status: r.status as PlanStatus,
      version: Number(r.version),
      policyVersion: String(r.policy_version),
      initialBaseCommit: String(r.initial_base_commit),
      limits: JSON.parse(String(r.limits_json)) as PlanLimits,
      waitReason: s(r.wait_reason) as WaitReason | undefined,
      waitDetail: s(r.wait_detail),
      delegationId: s(r.delegation_id),
      createdBy: String(r.created_by),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      tasks,
    };
  }

  requirePlan(id: string): AutomationPlan {
    const p = this.getPlan(id);
    if (!p) throw new NotFoundError(`Automation plan not found: ${id}`);
    return p;
  }

  listPlans(filter: { projectId?: string; status?: PlanStatus } = {}): AutomationPlan[] {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.projectId) {
      where.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.status) {
      where.push('status = ?');
      params.push(filter.status);
    }
    const rows = this.db
      .prepare(
        `SELECT id FROM automation_plans ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT 200`,
      )
      .all(...params) as { id: string }[];
    return rows.map((r) => this.requirePlan(r.id));
  }

  activePlanFor(projectId: string): AutomationPlan | undefined {
    const r = this.db
      .prepare(
        "SELECT id FROM automation_plans WHERE project_id = ? AND status NOT IN ('DRAFT','COMPLETED','CANCELLED','FAILED')",
      )
      .get(projectId) as { id: string } | undefined;
    return r ? this.requirePlan(r.id) : undefined;
  }

  /**
   * Validated status change (+ transition record + event) in one transaction. Same-status
   * calls only refresh the wait reason. `expectedVersion` gives optimistic concurrency.
   */
  transition(
    planId: string,
    to: PlanStatus,
    o: { reason?: WaitReason | null; detail?: string | null; actor: string; expectedVersion?: number; extra?: Record<string, unknown> },
  ): AutomationPlan {
    return immediate(this.db, () => {
      const cur = this.requirePlan(planId);
      if (o.expectedVersion !== undefined && o.expectedVersion !== cur.version) {
        throw new ConflictError(`Plan ${planId} changed (version ${cur.version}, expected ${o.expectedVersion})`, {
          reason: 'VERSION_MISMATCH',
          version: cur.version,
        });
      }
      const reason = o.reason === undefined ? cur.waitReason ?? null : o.reason;
      const detail = o.detail === undefined ? cur.waitDetail ?? null : o.detail === null ? null : redactString(o.detail);
      if (cur.status === to) {
        if ((cur.waitReason ?? null) === reason && (cur.waitDetail ?? null) === detail) return cur;
      } else {
        planStateMachine.assertTransition(cur.status, to);
      }
      const now = isoNow(this.clock);
      this.db
        .prepare('UPDATE automation_plans SET status = ?, wait_reason = ?, wait_detail = ?, version = version + 1, updated_at = ? WHERE id = ?')
        .run(to, reason, detail, now, planId);
      if (cur.status !== to) {
        this.db
          .prepare(
            `INSERT INTO automation_transitions (plan_id, from_status, to_status, reason_code, actor, detail_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(planId, cur.status, to, reason, o.actor, JSON.stringify(redactValue({ detail, ...o.extra })), now);
      }
      this.appendEvent(planId, cur.status === to ? 'PLAN_WAIT_REASON' : 'PLAN_STATUS_CHANGED', {
        from: cur.status,
        to,
        reason,
        detail,
        actor: o.actor,
        ...o.extra,
      });
      return this.requirePlan(planId);
    });
  } // prettier-ignore

  setDelegation(planId: string, consentId: string | null): void {
    this.db
      .prepare(
        'UPDATE automation_plans SET delegation_id = ?, version = version + 1, updated_at = ? WHERE id = ?',
      )
      .run(consentId, isoNow(this.clock), planId);
  }

  transitions(planId: string) {
    return (
      this.db
        .prepare('SELECT * FROM automation_transitions WHERE plan_id = ? ORDER BY id')
        .all(planId) as Row[]
    ).map((t) => ({
      from: String(t.from_status),
      to: String(t.to_status),
      reason: s(t.reason_code),
      actor: String(t.actor),
      createdAt: String(t.created_at),
    }));
  }

  // ---------------------------------------------------------------- steps
  /** Idempotent: the same key always yields the original step. */
  addStep(st: {
    planId: string;
    taskId: string;
    stepType: StepType;
    runId?: string;
    reviewId?: string;
    sourceCandidate?: string;
    detail?: Record<string, unknown>;
    idempotencyKey: string;
  }): { step: AutomationStep; created: boolean } {
    const existing = this.db.prepare('SELECT id FROM automation_steps WHERE idempotency_key = ?').get(st.idempotencyKey) as
      | { id: string }
      | undefined;
    if (existing) return { step: this.getStep(existing.id) as AutomationStep, created: false };
    const id = crypto.randomUUID();
    try {
      immediate(this.db, () => {
        this.db
          .prepare(
            `INSERT INTO automation_steps (id, plan_id, task_id, step_type, run_id, review_id, source_candidate,
               detail_json, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(id, st.planId, st.taskId, st.stepType, st.runId ?? null, st.reviewId ?? null, st.sourceCandidate ?? null,
            JSON.stringify(redactValue(st.detail ?? {})), st.idempotencyKey, isoNow(this.clock));
        this.appendEvent(st.planId, `STEP_${st.stepType}`, { taskId: st.taskId, runId: st.runId, reviewId: st.reviewId, sourceCandidate: st.sourceCandidate, ...st.detail });
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        const again = this.db.prepare('SELECT id FROM automation_steps WHERE idempotency_key = ?').get(st.idempotencyKey) as { id: string } | undefined;
        if (again) return { step: this.getStep(again.id) as AutomationStep, created: false };
        throw new ConflictError('This run or review already belongs to an automation step');
      }
      throw err;
    }
    return { step: this.getStep(id) as AutomationStep, created: true };
  } // prettier-ignore

  getStep(id: string): AutomationStep | undefined {
    const r = this.db.prepare('SELECT * FROM automation_steps WHERE id = ?').get(id) as Row | undefined;
    return r ? toStep(r) : undefined;
  }

  steps(planId: string, taskId?: string): AutomationStep[] {
    const rows = (
      taskId
        ? this.db
            .prepare(
              'SELECT * FROM automation_steps WHERE plan_id = ? AND task_id = ? ORDER BY created_at, rowid',
            )
            .all(planId, taskId)
        : this.db
            .prepare('SELECT * FROM automation_steps WHERE plan_id = ? ORDER BY created_at, rowid')
            .all(planId)
    ) as Row[];
    return rows.map(toStep);
  }

  planForRun(runId: string): string | undefined {
    const r = this.db
      .prepare("SELECT plan_id FROM automation_steps WHERE run_id = ? AND step_type = 'RUN'")
      .get(runId) as { plan_id: string } | undefined;
    return r?.plan_id;
  }

  // ---------------------------------------------------------------- events
  appendEvent(planId: string, type: string, payload: Record<string, unknown>): AutomationEvent {
    const ev = immediate(this.db, () => {
      const { seq } = this.db
        .prepare('SELECT COALESCE(MAX(sequence), 0) + 1 AS seq FROM automation_events WHERE plan_id = ?')
        .get(planId) as { seq: number };
      const now = isoNow(this.clock);
      const json = JSON.stringify(redactValue(payload));
      this.db
        .prepare(
          'INSERT INTO automation_events (plan_id, sequence, type, payload_json, created_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(planId, seq, type, json, now);
      return { planId, sequence: seq, type, payload: JSON.parse(json) as unknown, createdAt: now };
    });
    if (this.listeners.size) setImmediate(() => this.listeners.forEach((l) => l(planId)));
    return ev;
  }

  events(planId: string, after = 0, limit = 500): AutomationEvent[] {
    return (
      this.db
        .prepare(
          'SELECT * FROM automation_events WHERE plan_id = ? AND sequence > ? ORDER BY sequence LIMIT ?',
        )
        .all(planId, after, limit) as Row[]
    ).map((e) => ({
      planId,
      sequence: Number(e.sequence),
      type: String(e.type),
      payload: JSON.parse(String(e.payload_json)) as unknown,
      createdAt: String(e.created_at),
    }));
  }

  // ---------------------------------------------------------------- idempotent commands
  getCommand(key: string): { planId: string; command: string; result: unknown } | undefined {
    const r = this.db.prepare('SELECT * FROM automation_commands WHERE idempotency_key = ?').get(key) as
      Row | undefined;
    return r
      ? { planId: String(r.plan_id), command: String(r.command), result: JSON.parse(String(r.result_json)) }
      : undefined;
  }

  saveCommand(key: string, planId: string, command: string, result: unknown): void {
    try {
      this.db
        .prepare(
          'INSERT INTO automation_commands (idempotency_key, plan_id, command, result_json, created_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(key, planId, command, JSON.stringify(redactValue(result)), isoNow(this.clock));
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
    }
  }

  // ---------------------------------------------------------------- candidates & promotions
  saveCandidate(c: Omit<CandidateSnapshot, 'createdAt'>): CandidateSnapshot {
    this.db
      .prepare(
        `INSERT INTO candidate_snapshots (run_id, plan_id, task_id, base_commit, candidate_commit, tree_hash, ref_name,
           parent_candidate, files_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(c.runId, c.planId, c.taskId, c.baseCommit, c.candidateCommit, c.treeHash, c.refName, c.parentCandidate ?? null,
        JSON.stringify(c.files), isoNow(this.clock));
    return this.candidateForRun(c.runId) as CandidateSnapshot;
  } // prettier-ignore

  candidateForRun(runId: string): CandidateSnapshot | undefined {
    const r = this.db.prepare('SELECT * FROM candidate_snapshots WHERE run_id = ?').get(runId) as
      Row | undefined;
    return r ? toCandidate(r) : undefined;
  }

  candidates(planId: string): CandidateSnapshot[] {
    return (
      this.db
        .prepare('SELECT * FROM candidate_snapshots WHERE plan_id = ? ORDER BY created_at, rowid')
        .all(planId) as Row[]
    ).map(toCandidate);
  }

  savePromotion(p: { planId: string; projectId: string; taskId: string; candidateCommit: string; previousTip?: string; newTip: string; actor: string }): void {
    this.db
      .prepare(
        `INSERT INTO candidate_promotions (plan_id, project_id, task_id, candidate_commit, previous_approved_tip,
           new_approved_tip, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(p.planId, p.projectId, p.taskId, p.candidateCommit, p.previousTip ?? null, p.newTip, p.actor, isoNow(this.clock));
  } // prettier-ignore

  promotions(planId: string) {
    return (
      this.db.prepare('SELECT * FROM candidate_promotions WHERE plan_id = ? ORDER BY id').all(planId) as Row[]
    ).map((p) => ({
      taskId: String(p.task_id),
      candidateCommit: String(p.candidate_commit),
      previousApprovedTip: s(p.previous_approved_tip),
      newApprovedTip: String(p.new_approved_tip),
      actor: String(p.actor),
      createdAt: String(p.created_at),
    }));
  }

  // ---------------------------------------------------------------- fix instructions
  saveFix(f: { planId: string; taskId: string; sourceRunId: string; targetRunId: string; reviewId: string; instructionHash: string; content: string; candidateCommit: string }): void {
    this.db
      .prepare(
        `INSERT INTO automation_fix_instructions (plan_id, task_id, source_run_id, target_run_id, review_id,
           instruction_hash, content, candidate_commit, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(f.planId, f.taskId, f.sourceRunId, f.targetRunId, f.reviewId, f.instructionHash, redactString(f.content), f.candidateCommit, isoNow(this.clock));
  } // prettier-ignore

  fixes(planId: string) {
    return (
      this.db
        .prepare('SELECT * FROM automation_fix_instructions WHERE plan_id = ? ORDER BY id')
        .all(planId) as Row[]
    ).map((f) => ({
      taskId: String(f.task_id),
      sourceRunId: String(f.source_run_id),
      targetRunId: String(f.target_run_id),
      reviewId: String(f.review_id),
      instructionHash: String(f.instruction_hash),
      content: String(f.content),
      candidateCommit: String(f.candidate_commit),
      createdAt: String(f.created_at),
    }));
  }

  // ---------------------------------------------------------------- delegations
  createDelegation(d: { planId: string; projectId: string; policyVersion: string; policyHash: string; scope: DelegationScope; expiresAt: string; confirmedBy: string; confirmationText: string }): Delegation {
    const consentId = `consent_${crypto.randomUUID()}`;
    try {
      immediate(this.db, () => {
        this.db
          .prepare(
            `INSERT INTO automation_delegations (consent_id, plan_id, project_id, policy_version, policy_hash, scope_json,
               allowed_paths_json, max_bytes, expires_at, confirmed_by, confirmation_text, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(consentId, d.planId, d.projectId, d.policyVersion, d.policyHash, JSON.stringify(d.scope),
            JSON.stringify(d.scope.allowedPaths), d.scope.maxInputBytes, d.expiresAt, d.confirmedBy, d.confirmationText, isoNow(this.clock));
        this.setDelegation(d.planId, consentId);
        this.appendEvent(d.planId, 'DELEGATION_CREATED', { consentId, policyHash: d.policyHash, expiresAt: d.expiresAt, scope: d.scope, actor: d.confirmedBy });
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw new ConflictError('A delegation already exists for this plan or project (consent ids cannot be reused)');
      throw err;
    }
    return this.getDelegation(consentId) as Delegation;
  } // prettier-ignore

  getDelegation(consentId: string): Delegation | undefined {
    const r = this.db.prepare('SELECT * FROM automation_delegations WHERE consent_id = ?').get(consentId) as
      Row | undefined;
    if (!r) return undefined;
    return {
      consentId: String(r.consent_id),
      planId: String(r.plan_id),
      projectId: String(r.project_id),
      policyVersion: String(r.policy_version),
      policyHash: String(r.policy_hash),
      scope: JSON.parse(String(r.scope_json)) as DelegationScope,
      expiresAt: String(r.expires_at),
      revokedAt: s(r.revoked_at),
      revokedBy: s(r.revoked_by),
      confirmedBy: String(r.confirmed_by),
      createdAt: String(r.created_at),
    };
  }

  revokeDelegation(consentId: string, by: string, reason: string): Delegation {
    const d = this.getDelegation(consentId);
    if (!d) throw new NotFoundError(`Delegation not found: ${consentId}`);
    if (d.revokedAt) return d;
    immediate(this.db, () => {
      this.db.prepare('UPDATE automation_delegations SET revoked_at = ?, revoked_by = ? WHERE consent_id = ?').run(isoNow(this.clock), by, consentId);
      this.appendEvent(d.planId, 'DELEGATION_REVOKED', { consentId, by, reason });
    });
    return this.getDelegation(consentId) as Delegation;
  } // prettier-ignore
}

function toStep(r: Row): AutomationStep {
  return {
    id: String(r.id),
    planId: String(r.plan_id),
    taskId: String(r.task_id),
    stepType: r.step_type as StepType,
    runId: s(r.run_id),
    reviewId: s(r.review_id),
    sourceCandidate: s(r.source_candidate),
    detail: JSON.parse(String(r.detail_json)) as Record<string, unknown>,
    createdAt: String(r.created_at),
  };
}

function toCandidate(r: Row): CandidateSnapshot {
  return {
    runId: String(r.run_id),
    planId: String(r.plan_id),
    taskId: String(r.task_id),
    baseCommit: String(r.base_commit),
    candidateCommit: String(r.candidate_commit),
    treeHash: String(r.tree_hash),
    refName: String(r.ref_name),
    parentCandidate: s(r.parent_candidate),
    files: JSON.parse(String(r.files_json)) as CandidateSnapshot['files'],
    createdAt: String(r.created_at),
  };
}
