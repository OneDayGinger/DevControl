import crypto from 'node:crypto';
import path from 'node:path';
import { SnapshotError } from '../automation/candidates.js';
import type { ProjectConfig } from '../config/schema.js';
import { isTerminalRunStatus, type Run } from '../domain/run.js';
import type { Task } from '../domain/task.js';
import { addWorktree, git, worktreeTreeHash } from '../git/git.js';
import { createVerificationCheckpoint } from '../git/checkpoint.js';
import { assertCleanWorkspaceParents, workspaceRoot } from '../git/workspace-layout.js';
import { defaultTreeKiller } from '../runner/process-manager.js';
import { OUTPUT_TAIL, runCommand } from './deterministic-checks.js';
import type { Store } from '../storage/store.js';
import type { IndependentCheckResult, IndependentVerification } from '../storage/verification-repository.js';
import { ConfigError, ConflictError, ValidationError } from '../util/errors.js';
import { redactString } from '../util/redact.js';
import { isoNow } from '../util/time.js';

/**
 * DC-V2-05: DevControl's own, bounded, auditable verdict on a terminal Claude Run — independent
 * of Claude's narrative/exit code and of the GPT Supervisor. A `PASS` here means every required,
 * project-approved command actually ran (outside the Claude CLI process, on an immutable
 * snapshot of the run) and exited 0; anything short of that is FAIL/BLOCKED/INCONCLUSIVE, never
 * PASS. This never changes `Run.status`, never auto-promotes code, and never calls Claude or GPT.
 */

export const INDEPENDENT_VERIFICATION_POLICY_VERSION = 'dc-v2-05-v1';

/** Fingerprint of what an attempt committed to verifying (not of its result). */
function fingerprintOf(runId: string, policyHash: string): string {
  return crypto.createHash('sha256').update(`${runId}|${policyHash}`).digest('hex');
}

/** Hash of the project's admin-approved command set at the moment of verification. */
export function verificationPolicyHash(project: ProjectConfig): string {
  return crypto.createHash('sha256').update(JSON.stringify(project.verification.commands)).digest('hex');
}

export type RunIndependentVerificationInput = {
  run: Run;
  task: Task;
  project: ProjectConfig;
  actor: string;
  /** Explicit operator acknowledgement that commands execute on this host (HOST_RESTRICTED is not a sandbox). */
  confirmed: boolean;
  dataDir: string;
  signal?: AbortSignal;
  /** Internal project plan dispatch only; never exposed by the API. */
  projectPlanId?: string;
};

export async function runIndependentVerification(
  store: Store,
  input: RunIndependentVerificationInput,
): Promise<IndependentVerification> {
  const { run, project } = input;
  const owner = store.db.prepare("SELECT plan_id FROM project_plan_executions WHERE status='RUNNING'").get() as { plan_id: string } | undefined;
  if (owner && owner.plan_id !== input.projectPlanId) throw new ConflictError('Independent verification slot is reserved by a project plan');
  if (!isTerminalRunStatus(run.status)) {
    throw new ConflictError(`Run ${run.id} is ${run.status}; independent verification runs only after it ends`);
  }
  if (!input.confirmed) {
    throw new ValidationError(
      'Independent verification executes project-approved verification.commands on this host ' +
        '(HOST_RESTRICTED is not a sandbox); pass --confirm to acknowledge and proceed',
    );
  }

  const policyHash = verificationPolicyHash(project);
  const fingerprint = fingerprintOf(run.id, policyHash);

  // A RUNNING row older than every command's own timeout (plus setup/teardown slack) can only
  // be a crashed/killed attempt: no live process could still be inside its own timeout bound.
  const staleAfterMs = 120_000 + project.verification.commands.reduce((s, c) => s + c.timeoutSeconds * 1000, 0);
  const prior = store.verifications.active(run.id);
  if (prior) {
    const ageMs = Date.now() - Date.parse(prior.startedAt);
    if (ageMs < staleAfterMs) {
      throw new ConflictError(
        `An independent verification for run ${run.id} is already in progress (started ${prior.startedAt})`,
        { reason: 'ALREADY_IN_PROGRESS', verificationId: prior.id },
      );
    }
    // Never auto-retried: this only records that the orphaned attempt is over, non-PASS.
    store.verifications.finish(prior.id, {
      status: 'INCONCLUSIVE',
      endedAt: isoNow(),
      durationMs: ageMs,
      blockReason: 'ORPHANED',
      blockDetail:
        'a previous independent verification attempt for this run did not report a terminal result within ' +
        'its expected bound (process crash, kill, or daemon restart); no automatic retry was performed',
    });
  }

  const id = crypto.randomUUID();
  const startedAt = isoNow();
  store.verifications.start({
    id,
    runId: run.id,
    fingerprint,
    policyVersion: INDEPENDENT_VERIFICATION_POLICY_VERSION,
    actor: input.actor,
    projectPlanId: input.projectPlanId,
  });

  const checks: IndependentCheckResult[] = [];
  let checkpoint: { checkpointCommit: string; treeHash: string } | undefined;
  let status: IndependentVerification['status'] = 'INCONCLUSIVE';
  let blockReason: string | undefined;
  let blockDetail: string | undefined;
  let verifyWorkspace: string | undefined;
  let branchName: string | undefined;

  try {
    try {
      checkpoint = await createVerificationCheckpoint(store, { run, project });
    } catch (err) {
      if (!(err instanceof SnapshotError)) throw err;
      status = 'BLOCKED';
      blockReason = err.reason;
      blockDetail = err.message;
    }

    if (checkpoint && status !== 'BLOCKED') {
      const commands = project.verification.commands;
      if (input.signal?.aborted) {
        status = 'INCONCLUSIVE';
        blockReason = 'ABORTED';
        blockDetail = 'verification was cancelled before commands could start';
      } else if (commands.length === 0) {
        status = 'INCONCLUSIVE';
        blockReason = 'NO_COMMANDS';
        blockDetail = 'project.yaml defines no verification.commands; independent verification has nothing authorized to run';
      } else {
        branchName = `devcontrol/verify/${id}`;
        const target = path.join(workspaceRoot(path.dirname(input.dataDir)), 'verify-worktrees', id);
        assertCleanWorkspaceParents(target);
        verifyWorkspace = target;
        await addWorktree(project.repoPath, verifyWorkspace, branchName, checkpoint.checkpointCommit);

        const killer = defaultTreeKiller();
        let sawSpawnError = false;
        let sawTimeout = false;
        let sawAbort = false;
        let sawFail = false;
        for (const c of commands) {
          // An abort is never an independent PASS, even if a child exits 0 while being killed.
          if (input.signal?.aborted) {
            sawAbort = true;
            break;
          }
          const r = await runCommand(c.run, verifyWorkspace, c.timeoutSeconds * 1000, input.signal, killer);
          const tail = redactString(r.output.slice(-OUTPUT_TAIL));
          if (r.aborted) {
            sawAbort = true;
            checks.push({ name: c.name, command: c.run, status: 'INCONCLUSIVE', detail: 'verification cancelled', durationMs: r.durationMs, outputTail: tail });
            break;
          } else if (r.spawnError) {
            sawSpawnError = true;
            checks.push({ name: c.name, command: c.run, status: 'BLOCKED', detail: `could not start: ${redactString(r.spawnError)}` });
          } else if (r.timedOut) {
            sawTimeout = true;
            checks.push({ name: c.name, command: c.run, status: 'INCONCLUSIVE', detail: `timed out after ${c.timeoutSeconds}s`, durationMs: r.durationMs, outputTail: tail });
          } else {
            const ok = r.exitCode === 0;
            if (!ok) sawFail = true;
            checks.push({
              name: c.name,
              command: c.run,
              status: ok ? 'PASS' : 'FAIL',
              detail: `exit code ${r.exitCode}`,
              exitCode: r.exitCode ?? undefined,
              durationMs: r.durationMs,
              outputTail: tail,
            });
          }
        }
        status = sawAbort ? 'INCONCLUSIVE' : sawSpawnError ? 'BLOCKED' : sawTimeout ? 'INCONCLUSIVE' : sawFail ? 'FAIL' : 'PASS';
        if (sawAbort) {
          blockReason = 'ABORTED';
          blockDetail = 'verification was cancelled; remaining commands were not executed';
        } else if (status === 'BLOCKED') {
          blockReason = 'COMMAND_UNAVAILABLE';
          blockDetail = 'one or more verification commands could not be started; see the per-check detail';
        } else if (status === 'INCONCLUSIVE') {
          blockReason = 'TIMEOUT';
          blockDetail = 'one or more verification commands timed out; see the per-check detail';
        }

        // The checkpoint commit is immutable, but the temporary checkout is not. A command
        // may alter source files and exit 0. Never call that a verified PASS.
        const afterTree = await worktreeTreeHash(verifyWorkspace);
        const afterHead = (await git(verifyWorkspace, ['rev-parse', 'HEAD'])).stdout.trim();
        if (afterTree !== checkpoint.treeHash || afterHead !== checkpoint.checkpointCommit) {
          status = 'INCONCLUSIVE';
          blockReason = 'WORKTREE_MUTATED';
          blockDetail = 'verification command changed the temporary checkout source or its Git HEAD';
          for (const check of checks) {
            if (check.status === 'PASS') {
              check.status = 'INCONCLUSIVE';
              check.detail += ' (verification checkout changed)';
            }
          }
        }
      }
    }
  } catch (err) {
    status = err instanceof ConfigError ? 'BLOCKED' : 'INCONCLUSIVE';
    blockReason = err instanceof ConfigError ? 'WORKSPACE_ENVIRONMENT' : 'INTERNAL_ERROR';
    blockDetail = (err as Error).message ?? String(err);
  } finally {
    if (verifyWorkspace) {
      try {
        await git(project.repoPath, ['worktree', 'remove', '--force', verifyWorkspace]);
      } catch {
        /* best effort: a stray directory is harmless scratch space, never the source worktree */
      }
      if (branchName) {
        try {
          await git(project.repoPath, ['branch', '-D', branchName]);
        } catch {
          /* ignore */
        }
      }
    }
  }

  const endedAt = isoNow();
  return store.verifications.finish(id, {
    status,
    checkpointCommit: checkpoint?.checkpointCommit,
    checkpointTree: checkpoint?.treeHash,
    policyHash,
    commandsJson: JSON.stringify(project.verification.commands),
    checksJson: JSON.stringify(checks),
    blockReason,
    blockDetail: blockDetail ? redactString(blockDetail) : undefined,
    endedAt,
    durationMs: Date.parse(endedAt) - Date.parse(startedAt),
  });
}
