import type { Run } from '../domain/run.js';
import { TASK_STATUSES, type TaskStatus } from '../domain/task.js';
import type { RunEventCounts } from '../storage/event-repository.js';
import type { Store } from '../storage/store.js';

/** Issue indicators derived only from recorded events — nothing is guessed. */
export type RunIssues = {
  warnings: number;
  warningCodes: Record<string, number>;
  stderrLines: number;
  toolErrors: number;
  protectionViolations: number;
  droppedEvents: number;
};

export type RunWithIssues = Run & { issues: RunIssues; lastSequence: number };

const FAILURE_STATUSES = new Set(['FAILED', 'TIMED_OUT', 'INTERRUPTED']);

export function issuesFrom(counts: RunEventCounts | undefined): RunIssues {
  const byType = counts?.byType ?? {};
  const codes = counts?.warningCodes ?? {};
  return {
    warnings: byType.SYSTEM_WARNING ?? 0,
    warningCodes: codes,
    stderrLines: byType.STDERR ?? 0,
    toolErrors: 0,
    protectionViolations: codes.PROTECTION_VIOLATION ?? 0,
    droppedEvents: codes.EVENTS_DROPPED ?? 0,
  };
}

export class QueryService {
  constructor(private readonly store: Store) {}

  withIssues(runs: Run[]): RunWithIssues[] {
    const counts = this.store.events.issueCounts(runs.map((r) => r.id));
    const toolErrors = this.toolErrorCounts(runs.map((r) => r.id));
    return runs.map((r) => {
      const c = counts.get(r.id);
      const total = Object.values(c?.byType ?? {}).reduce((a, b) => a + b, 0);
      return {
        ...r,
        issues: { ...issuesFrom(c), toolErrors: toolErrors.get(r.id) ?? 0 },
        lastSequence: total,
      };
    });
  }

  private toolErrorCounts(runIds: string[]): Map<string, number> {
    const out = new Map<string, number>();
    if (runIds.length === 0) return out;
    const rows = this.store.db
      .prepare(
        `SELECT run_id, COUNT(*) AS n FROM events
         WHERE type = 'TOOL_FINISHED' AND json_extract(payload_json, '$.isError') = 1
           AND run_id IN (${runIds.map(() => '?').join(',')}) GROUP BY run_id`,
      )
      .all(...runIds) as { run_id: string; n: number }[];
    for (const r of rows) out.set(r.run_id, r.n);
    return out;
  }

  /** Overview numbers. Progress = COMPLETED / all tasks (BLOCKED etc. stay in the denominator). */
  summary(projectId?: string, recentLimit = 20) {
    const tasks = this.store.tasks.list({ projectId });
    const byStatus = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0])) as Record<TaskStatus, number>;
    for (const t of tasks) byStatus[t.status]++;
    const recentRuns = this.withIssues(this.store.runs.list({ projectId, limit: recentLimit }));
    const activeRuns = this.withIssues(this.store.runs.list({ projectId, active: true }));
    return {
      projectId: projectId ?? null,
      projects: this.store.projects.list(),
      tasks: { total: tasks.length, byStatus },
      progress: { completed: byStatus.COMPLETED, total: tasks.length },
      activeRuns,
      recentRuns,
      lastEventAt: this.store.events.lastEventAt(projectId) ?? null,
      issues: {
        runsWithFailure: recentRuns.filter((r) => FAILURE_STATUSES.has(r.status)).length,
        warningEvents: recentRuns.reduce((a, r) => a + r.issues.warnings, 0),
        protectionViolations: recentRuns.reduce((a, r) => a + r.issues.protectionViolations, 0),
        droppedEvents: recentRuns.reduce((a, r) => a + r.issues.droppedEvents, 0),
        scope: `last ${recentRuns.length} runs`,
      },
    };
  }
}
