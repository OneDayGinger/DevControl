import type { RunEvent } from '../domain/event.js';
import type { FileChange, Run } from '../domain/run.js';
import type { Task } from '../domain/task.js';
import type { ResumePreview } from '../services/resume.js';

export function table(headers: string[], rows: string[][]): string {
  if (rows.length === 0) return '';
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i] ?? 0)))
      .join('  ')
      .trimEnd();
  return [line(headers), ...rows.map(line)].join('\n') + '\n';
}

const short = (s: string | undefined, n: number) => (!s ? '' : s.length > n ? `${s.slice(0, n - 1)}…` : s);
const oneLine = (s: unknown) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();

export function duration(run: Pick<Run, 'startedAt' | 'endedAt' | 'createdAt'>): string {
  const start = Date.parse(run.startedAt ?? run.createdAt);
  const end = run.endedAt ? Date.parse(run.endedAt) : Date.now();
  if (Number.isNaN(start) || Number.isNaN(end)) return '';
  const s = Math.max(0, Math.round((end - start) / 1000));
  return s >= 3600
    ? `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`
    : s >= 60
      ? `${Math.floor(s / 60)}m${s % 60}s`
      : `${s}s`;
}

export function runRows(runs: Run[]): string[][] {
  return runs.map((r) => [
    r.id,
    `${r.projectId}/${r.taskId}`,
    String(r.attempt),
    r.status,
    r.createdAt.replace('T', ' ').slice(0, 19),
    duration(r),
    r.exitCode === undefined ? '' : String(r.exitCode),
  ]);
}
export const RUN_HEADERS = ['RUN', 'TASK', 'TRY', 'STATUS', 'CREATED', 'DURATION', 'EXIT'];

export function taskRows(tasks: Task[]): string[][] {
  return tasks.map((t) => [`${t.projectId}/${t.id}`, t.status, short(t.title, 50), t.dependencies.join(',')]);
}
export const TASK_HEADERS = ['TASK', 'STATUS', 'TITLE', 'DEPENDS ON'];

export function formatTask(t: Task, extra: { unmetDependencies: string[]; runs: Run[] }): string {
  const list = (items: string[]) => (items.length ? items.map((i) => `  - ${i}`).join('\n') : '  (none)');
  const lines = [
    `Task:        ${t.projectId}/${t.id}`,
    `Title:       ${t.title}`,
    `Status:      ${t.status}`,
    `Spec:        ${t.specPath}`,
    `Spec hash:   ${t.specHash}`,
    `Depends on:  ${t.dependencies.join(', ') || '(none)'}${extra.unmetDependencies.length ? `  [unmet: ${extra.unmetDependencies.join(', ')}]` : ''}`,
    `Limits:      ${t.limits.timeoutSeconds ? `timeout ${t.limits.timeoutSeconds}s` : 'default timeout'}${t.limits.maxTurns ? `, max ${t.limits.maxTurns} turns` : ''}`,
    '',
    'Objective:',
    t.objective
      .split('\n')
      .map((l) => `  ${l}`)
      .join('\n'),
    '',
    'Scope:',
    list(t.scope),
    '',
    'Out of scope:',
    list(t.outOfScope),
    '',
    'Acceptance criteria:',
    list(t.acceptanceCriteria),
    '',
    'Verification:',
    list(t.verification),
    '',
    `Runs: ${extra.runs.length}`,
  ];
  let out = lines.join('\n') + '\n';
  if (extra.runs.length) out += table(RUN_HEADERS, runRows(extra.runs));
  return out;
}

export function formatRun(run: Run, task: Task | undefined, changes: FileChange[] | undefined): string {
  const lines = [
    `Run:          ${run.id}`,
    `Status:       ${run.status}`,
    `Task:         ${run.projectId}/${run.taskId}${task ? ` (${task.status})` : ''}`,
    `Attempt:      ${run.attempt}`,
    `Spec hash:    ${run.taskSpecHash}${task && task.specHash !== run.taskSpecHash ? '  (task spec has changed since)' : ''}`,
    `Session:      ${run.claudeSessionId ?? '-'}`,
    `Workspace:    ${run.workspacePath ?? '-'}`,
    `Branch:       ${run.branchName ?? '-'}`,
    `Base commit:  ${run.baseCommit ?? '-'}`,
    `Created:      ${run.createdAt}`,
    `Started:      ${run.startedAt ?? '-'}`,
    `Ended:        ${run.endedAt ?? '-'}`,
    `Duration:     ${duration(run)}`,
    `Timeout:      ${run.timeoutSeconds}s`,
    `Exit code:    ${run.exitCode ?? '-'}${run.signal ? ` (signal ${run.signal})` : ''}`,
  ];
  if (run.stopReason) lines.push(`Stop reason:  ${run.stopReason}`);
  if (run.errorCode || run.errorMessage)
    lines.push(`Error:        [${run.errorCode ?? ''}] ${run.errorMessage ?? ''}`);
  if (changes) {
    lines.push(`Files changed: ${changes.length}`);
    for (const f of changes) lines.push(`  ${formatChange(f)}`);
  } else {
    lines.push('Files changed: (not collected)');
  }
  return lines.join('\n') + '\n';
}

export function formatResumePreview(p: ResumePreview): string {
  const lines = [
    `Source run:    ${p.sourceRunId} (${p.sourceStatus})`,
    `Task:          ${p.projectId}/${p.taskId}`,
    `Spec hash:     ${p.taskSpecHash}${p.currentTaskSpecHash && p.currentTaskSpecHash !== p.taskSpecHash ? '  (task spec has changed since — resume refused)' : ''}`,
    `Base commit:   ${p.baseCommit ?? '-'}`,
    `Worktree:      ${p.worktreePath ?? '-'} (${p.worktreeExists ? 'present' : 'MISSING'})`,
    `HEAD now:      ${p.headCommit ?? '-'}${p.commitsAheadOfBase ? ` (${p.commitsAheadOfBase} commit(s) ahead of base)` : ''}`,
    `Changes:       ${p.filesChanged} file(s) vs. base; staged ${p.staged}, unstaged ${p.unstaged}, untracked ${p.untracked}`,
    `Checkpoint:    would write ${p.plannedRefName}`,
  ];
  if (p.alreadyResumed) lines.push(`Already resumed as run ${p.alreadyResumed.newRunId}`);
  if (p.driftDetected) lines.push('Drift:         worktree changed since the run finished');
  if (p.policyViolations.length) lines.push(`Policy:        ${p.policyViolations.join('; ')}`);
  if (p.protectedPathViolations.length)
    lines.push(`Protected paths touched by the source run: ${p.protectedPathViolations.join(', ')}`);
  if (p.scopeViolations.length) lines.push(`Outside task scopePaths: ${p.scopeViolations.join(', ')}`);
  lines.push(
    p.eligible
      ? 'Eligible:      yes — `devcontrol run resume ' + p.sourceRunId + ' --confirm` will start a new run from this checkpoint'
      : `Eligible:      no\nBlockers:\n${p.blockers.map((b) => `  - ${b}`).join('\n')}`,
  );
  return lines.join('\n') + '\n';
}

export function formatChange(f: FileChange): string {
  const stat = f.binary ? 'binary' : `+${f.additions ?? 0} -${f.deletions ?? 0}`;
  const p = f.oldPath ? `${f.oldPath} -> ${f.path}` : f.path;
  return `${f.changeType.padEnd(8)} ${p}  (${stat})${f.protectedPathViolation ? '  [PROTECTED PATH]' : ''}`;
}

type Payload = Record<string, unknown>;

function toolSummary(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const i = input as Payload;
  for (const key of ['file_path', 'notebook_path', 'path']) {
    // Keep the end of long paths: the file name matters more than the worktree prefix.
    const p = i[key];
    if (typeof p === 'string') return p.length > 100 ? `…${p.slice(-99)}` : p;
  }
  for (const key of ['command', 'pattern', 'url', 'description', 'prompt']) {
    if (typeof i[key] === 'string') return short(oneLine(i[key]), 120);
  }
  return short(oneLine(JSON.stringify(i)), 120);
}

/** One human-readable line per event (used by `run logs`). */
export function formatEvent(e: RunEvent): string {
  const p = (e.payload ?? {}) as Payload;
  const time = e.timestamp.slice(11, 19);
  const prefix = `[${String(e.sequence).padStart(4)}] ${time} `;
  let text: string;
  switch (e.type) {
    case 'RUN_CREATED':
      text = `Run created (attempt ${p.attempt}, timeout ${p.timeoutSeconds}s)`;
      break;
    case 'RUN_STATUS_CHANGED':
      text = `Status: ${p.from} -> ${p.to}`;
      break;
    case 'RUN_STARTED':
      text = `Claude started (pid ${p.pid}, ${p.claudeVersion ?? 'unknown version'})`;
      break;
    case 'SESSION_STARTED':
      text = `Session ${p.sessionId ?? '?'} (${p.model ?? 'default model'})`;
      break;
    case 'ASSISTANT_MESSAGE':
      text =
        p.kind === 'thinking'
          ? `Claude (thinking): ${short(oneLine(p.text), 160)}`
          : `Claude: ${short(String(p.text ?? '').trim(), 2000).replace(/\n/g, '\n' + ' '.repeat(prefix.length + 8))}`;
      break;
    case 'TOOL_STARTED':
      text = `Tool: ${p.name} ${toolSummary(p.input)}`.trimEnd();
      break;
    case 'TOOL_FINISHED':
      text = `Tool ${p.isError ? 'failed' : 'done'}: ${p.name ?? p.toolUseId ?? ''}`;
      break;
    case 'CLAUDE_RESULT':
      text = `Result: ${p.subtype ?? ''}${p.isError ? ' (error)' : ''}, ${p.numTurns ?? '?'} turns${typeof p.totalCostUsd === 'number' ? `, $${p.totalCostUsd.toFixed(4)}` : ''}`;
      break;
    case 'CLAUDE_SYSTEM':
      text = `System: ${p.subtype ?? ''}`;
      break;
    case 'UNKNOWN_EVENT':
      text = `Unknown event: ${p.originalType}`;
      break;
    case 'STDERR':
      text = `stderr: ${p.line}`;
      break;
    case 'WORKSPACE_SNAPSHOT':
      text =
        p.phase === 'start'
          ? `Workspace: base ${String(p.baseCommit ?? '').slice(0, 12)} from ${p.repoBranch ?? p.baseRef}`
          : `Workspace: ${p.filesChanged} file(s) changed`;
      break;
    case 'FILE_CHANGED':
      text = `File ${formatChange(p as unknown as FileChange)}`;
      break;
    case 'SYSTEM_WARNING':
      text = `Warning [${p.code ?? ''}]: ${p.message ?? ''}`;
      break;
    case 'STOP_REQUESTED':
      text = `Stop requested (${p.reason})`;
      break;
    case 'RUN_FINISHED':
      text = 'Run finished';
      break;
    case 'RUN_FAILED':
      text = `Run failed: [${p.errorCode ?? ''}] ${p.message ?? ''}`;
      break;
    case 'RUN_CANCELLED':
      text = 'Run cancelled';
      break;
    case 'RUN_TIMED_OUT':
      text = `Run timed out: ${p.message ?? ''}`;
      break;
    case 'RUN_INTERRUPTED':
      text = `Run interrupted (${p.reason ?? ''})`;
      break;
    default:
      text = `${e.type}`;
  }
  return prefix + text;
}
