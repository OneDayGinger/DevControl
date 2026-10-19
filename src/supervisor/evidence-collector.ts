import crypto from 'node:crypto';
import fs from 'node:fs';
import type { ProjectConfig } from '../config/schema.js';
import type { Run } from '../domain/run.js';
import type { Task } from '../domain/task.js';
import { splitDiff } from '../git/diff-split.js';
import { matchesAny, worktreeTreeHash } from '../git/git.js';
import { parseTaskMarkdown } from '../parser/markdown-task.js';
import type { Store } from '../storage/store.js';
import { redactString, redactValue } from '../util/redact.js';
import { jsonSchemaFor, type OutputKind, type RefIndex } from './review-schema.js';
import { systemPrompt, userMessage } from './review-prompts.js';
import { countTokensUpperBound } from './token-counter.js';

/**
 * Builds the bounded, read-only evidence snapshot sent to the Supervisor (DC-P3-SPEC-v3 P3-02).
 * Only: the approved spec (as the run received it), recorded git changes, verified checks,
 * key events, human notes and Claude's final self-report (labelled as a claim). Never the
 * whole repository, raw thinking, or full event logs. Anything left out is listed with a reason.
 */

export const EVIDENCE_VERSION = 'evidence-v1';

/** Never sent, whatever the project config says. */
export const SENSITIVE_PATHS = [
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  'id_rsa*',
  'id_ed25519*',
  '*credentials*',
  'secrets/**',
  '.npmrc',
  '.netrc',
];

const MAX_EVENTS = 40;
const MAX_NOTES = 10;
const MAX_TEXT = 1500;
const OVERHEAD_MARGIN = 256;

type Hunk = { ref: string; text: string };
type FileEntry = {
  ref: string;
  path: string;
  oldPath?: string;
  changeType: string;
  binary: boolean;
  additions?: number;
  deletions?: number;
  protectedPathViolation: boolean;
  diff: 'INCLUDED' | 'PARTIAL' | 'OMITTED';
  omittedReason?: string;
  hunks: Hunk[];
};

export type EvidencePayload = {
  version: string;
  kind: OutputKind;
  task: {
    projectId: string;
    id: string;
    title: string;
    specRef: 'spec';
    specHash: string;
    objective: string;
    scope: string[];
    outOfScope: string[];
    acceptanceCriteria: { ref: string; index: number; text: string }[];
    verification: string[];
  };
  run?: { id: string; status: string; attempt: number; exitCode?: number; errorCode?: string };
  checks: { ref: string; name: string; status: string; detail: string; exitCode?: number }[];
  claudeSelfReport?: { ref: string; eventRef: string; isError: boolean; text: string; note: string };
  events: { ref: string; type: string; summary: string }[];
  humanNotes: { ref: string; text: string }[];
  humanMarks: { ref: string; criterion: number; verdict: string }[];
  human?: { question?: string; request?: string };
  files: FileEntry[];
  worktree?: { matchesRecordedDiff: boolean | null };
  limitations: string[];
};

export type Manifest = {
  evidenceHash: string;
  kind: OutputKind;
  projectId: string;
  taskId: string;
  runId?: string;
  included: {
    spec: true;
    checks: number;
    events: number;
    humanNotes: number;
    selfReport: boolean;
    files: { path: string; diff: string; hunks: number }[];
  };
  omitted: { item: string; reason: string }[];
  limitations: string[];
  evidenceIncomplete: boolean;
  inputTokens: number;
  maxInputTokens: number;
};

export type EvidenceSnapshot = {
  payload: EvidencePayload;
  evidenceHash: string;
  manifest: Manifest;
  refIndex: RefIndex;
  inputTokens: number;
  evidenceIncomplete: boolean;
  specHash: string;
  worktreeTreeHash?: string;
  /** The exact strings that will be sent (used for the request and token accounting). */
  request: { system: string; user: string; schema: Record<string, unknown> };
};

/** Canonical JSON (sorted keys) so equal inputs give equal hashes. */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    const entries = Object.entries(v as Record<string, unknown>)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${stableStringify(x)}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const clip = (s: string, n = MAX_TEXT) =>
  s.length > n ? `${s.slice(0, n)}…[truncated ${s.length - n} chars]` : s;

function unsafePath(p: string): boolean {
  return p.includes('\0') || p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.split(/[\\/]/).includes('..');
}

/** Hunks of one file section with new-side (or old-side for deletions) line ranges. */
export function hunksOf(path: string, section: string): Hunk[] {
  const lines = section.split('\n');
  const out: Hunk[] = [];
  let cur: { start: number; end: number; lines: string[] } | undefined;
  const flush = () => {
    if (cur) out.push({ ref: `diff:${path}:L${cur.start}-L${cur.end}`, text: cur.lines.join('\n') });
  };
  for (const line of lines) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m) {
      flush();
      const newStart = Number(m[3]);
      const newLen = m[4] === undefined ? 1 : Number(m[4]);
      const oldStart = Number(m[1]);
      const oldLen = m[2] === undefined ? 1 : Number(m[2]);
      const [start, len] = newLen > 0 ? [newStart, newLen] : [oldStart, oldLen];
      cur = { start: Math.max(start, 1), end: Math.max(start + len - 1, Math.max(start, 1)), lines: [line] };
    } else if (cur) cur.lines.push(line);
  }
  flush();
  return out;
}

export type CollectOptions = {
  kind: OutputKind;
  task: Task;
  project: ProjectConfig;
  run?: Run;
  human?: { question?: string; request?: string };
  maxInputTokens: number;
};

export async function collectEvidence(store: Store, opts: CollectOptions): Promise<EvidenceSnapshot> {
  const { task, run, project, kind } = opts;
  const limitations: string[] = [];
  const omitted: { item: string; reason: string }[] = [];

  // Spec as the run received it (or the current approved spec for task-level questions).
  const specContent = run ? run.taskSpecContent : task.specContent;
  const specHash = run ? run.taskSpecHash : task.specHash;
  let spec = task;
  try {
    const parsed = parseTaskMarkdown(specContent, { specPath: task.specPath, defaultProjectId: task.projectId });
    spec = { ...task, ...parsed };
  } catch {
    limitations.push('stored spec could not be re-parsed; using current task fields');
  }
  if (run && run.taskSpecHash !== task.specHash) limitations.push('task spec changed after this run (review uses the run spec)');

  const payload: EvidencePayload = {
    version: EVIDENCE_VERSION,
    kind,
    task: {
      projectId: task.projectId,
      id: task.id,
      title: clip(spec.title, 300),
      specRef: 'spec',
      specHash,
      objective: clip(spec.objective, 3000),
      scope: spec.scope.map((s) => clip(s, 500)),
      outOfScope: spec.outOfScope.map((s) => clip(s, 500)),
      acceptanceCriteria: spec.acceptanceCriteria.map((text, index) => ({ ref: `criterion:${index}`, index, text: clip(text, 500) })),
      verification: spec.verification.map((s) => clip(s, 500)),
    },
    checks: [],
    events: [],
    humanNotes: [],
    humanMarks: [],
    files: [],
    limitations,
  };
  if (opts.human) {
    payload.human = {
      ...(opts.human.question ? { question: clip(opts.human.question, 1000) } : {}),
      ...(opts.human.request ? { request: clip(opts.human.request, 1000) } : {}),
    };
  }

  let worktreeTree: string | undefined;
  let incomplete = false;
  const files: FileEntry[] = [];

  if (run) {
    const short = run.id.slice(0, 8);
    payload.run = { id: run.id, status: run.status, attempt: run.attempt, exitCode: run.exitCode, errorCode: run.errorCode };

    const checks = store.reviews.latestChecks(run.id);
    if (!checks.length) limitations.push('no deterministic checks have been run for this run (all verification NOT_RUN)');
    payload.checks = checks.map((c) => ({ ref: `check:${c.name}`, name: c.name, status: c.status, detail: clip(c.detail, 400), exitCode: c.exitCode }));

    const evs = store.events.list(run.id, {
      types: ['TOOL_STARTED', 'TOOL_FINISHED', 'SYSTEM_WARNING', 'RUN_FAILED', 'RUN_TIMED_OUT', 'RUN_CANCELLED', 'RUN_INTERRUPTED', 'CLAUDE_RESULT'],
      limit: 100_000,
    });
    const shellIds = new Set<string>();
    const key: EvidencePayload['events'] = [];
    for (const e of evs) {
      const p = (e.payload ?? {}) as Record<string, unknown>;
      const ref = `event:${short}:${e.sequence}`;
      if (e.type === 'TOOL_STARTED') {
        const name = String(p.name ?? '');
        if (!/^(Bash|PowerShell)$/.test(name)) continue;
        shellIds.add(String(p.toolUseId));
        const input = (p.input ?? {}) as Record<string, unknown>;
        key.push({ ref, type: 'COMMAND_STARTED', summary: clip(`${name}: ${String(input.command ?? '')}`, 300) });
      } else if (e.type === 'TOOL_FINISHED') {
        if (!shellIds.has(String(p.toolUseId))) continue;
        key.push({ ref, type: 'COMMAND_FINISHED', summary: `tool reported ${p.isError ? 'an ERROR' : 'no error'} (not a verified test result)` });
      } else if (e.type === 'CLAUDE_RESULT') {
        payload.claudeSelfReport = {
          ref: 'claim:result',
          eventRef: ref,
          isError: p.isError === true,
          text: clip(String(p.result ?? ''), MAX_TEXT),
          note: "Claude's own summary. A CLAIM, not verification.",
        };
      } else {
        key.push({ ref, type: e.type, summary: clip(`${String(p.code ?? p.errorCode ?? '')} ${String(p.message ?? '')}`.trim(), 300) });
      }
    }
    if (key.length > MAX_EVENTS) omitted.push({ item: `${key.length - MAX_EVENTS} older key events`, reason: 'EVENT_LIMIT' });
    payload.events = key.slice(-MAX_EVENTS);

    const changes = store.runs.getChanges(run.id);
    if (!changes) {
      limitations.push('no recorded git changes for this run');
    } else {
      if (changes.diffTruncated) {
        limitations.push('the recorded diff was truncated at collection time');
        incomplete = true;
      }
      const sections = new Map(splitDiff(changes.diff).map((s) => [s.path, s.text]));
      const sensitive = [...SENSITIVE_PATHS, ...project.protectedPaths];
      for (const f of changes.files) {
        const entry: FileEntry = {
          ref: `file:${f.path}`,
          path: f.path,
          ...(f.oldPath ? { oldPath: f.oldPath } : {}),
          changeType: f.changeType,
          binary: f.binary,
          additions: f.additions,
          deletions: f.deletions,
          protectedPathViolation: f.protectedPathViolation,
          diff: 'OMITTED',
          hunks: [],
        };
        const section = sections.get(f.path);
        if (unsafePath(f.path)) entry.omittedReason = 'UNSAFE_PATH';
        else if (matchesAny(f.path, sensitive)) entry.omittedReason = 'SENSITIVE_PATH';
        else if (f.binary) entry.omittedReason = 'BINARY';
        else if (section && /^(new|deleted) file mode 120000|^(old|new) mode 120000/m.test(section)) entry.omittedReason = 'SYMLINK';
        else if (!section) entry.omittedReason = 'NO_DIFF_SECTION';
        files.push(entry);
        if (entry.omittedReason) omitted.push({ item: `diff:${f.path}`, reason: entry.omittedReason });
        else (entry as FileEntry & { _section?: string })._section = section;
      }

      if (run.workspacePath && fs.existsSync(run.workspacePath)) {
        worktreeTree = await worktreeTreeHash(run.workspacePath).catch(() => undefined);
      }
      const matches = changes.treeHash && worktreeTree ? changes.treeHash === worktreeTree : null;
      payload.worktree = { matchesRecordedDiff: matches };
      if (matches === false) {
        limitations.push('the worktree changed after the run; the diff below is the recorded run diff, not the current files');
        incomplete = true;
      }
    }

    const notes = store.actions.list(task.projectId, task.id).filter((a) => !a.runId || a.runId === run.id);
    payload.humanNotes = notes
      .filter((a) => a.kind === 'NOTE')
      .slice(-MAX_NOTES)
      .map((a) => ({ ref: `note:${a.id}`, text: clip(String(a.payload.text ?? ''), 500) }));
    payload.humanMarks = notes
      .filter((a) => a.kind === 'CRITERION_MARK' && a.runId === run.id)
      .map((a) => ({ ref: `mark:${a.id}`, criterion: Number(a.payload.index), verdict: String(a.payload.verdict) }));
  }

  // ---- Fit everything into the input budget (bytes are an upper bound on tokens). ----
  const schema = jsonSchemaFor(kind);
  const system = systemPrompt(kind);
  const fixedTokens = countTokensUpperBound(system) + countTokensUpperBound(JSON.stringify(schema)) + OVERHEAD_MARGIN;
  const budget = opts.maxInputTokens - fixedTokens;
  const size = () => countTokensUpperBound(userMessage(JSON.stringify(redactValue({ ...payload, files }))));

  // Core too big: shed events, then notes, then the self-report text.
  while (size() > budget && payload.events.length) {
    payload.events.shift();
    omitted.push({ item: 'key event', reason: 'INPUT_BUDGET' });
  }
  while (size() > budget && payload.humanNotes.length) {
    payload.humanNotes.shift();
    omitted.push({ item: 'human note', reason: 'INPUT_BUDGET' });
  }
  if (size() > budget && payload.claudeSelfReport) {
    payload.claudeSelfReport.text = clip(payload.claudeSelfReport.text, 200);
  }

  // Diff hunks: protected-path violations first, then smaller files first.
  const order = files
    .filter((f) => (f as FileEntry & { _section?: string })._section)
    .sort((a, b) => Number(b.protectedPathViolation) - Number(a.protectedPathViolation) || ((a.additions ?? 0) + (a.deletions ?? 0)) - ((b.additions ?? 0) + (b.deletions ?? 0)));
  for (const f of order) {
    const section = (f as FileEntry & { _section?: string })._section as string;
    delete (f as FileEntry & { _section?: string })._section;
    const all = hunksOf(f.path, redactString(section));
    for (const h of all) {
      f.hunks.push(h);
      if (size() > budget) {
        f.hunks.pop();
        break;
      }
    }
    f.diff = f.hunks.length === all.length ? 'INCLUDED' : f.hunks.length ? 'PARTIAL' : 'OMITTED';
    if (f.diff !== 'INCLUDED') {
      f.omittedReason = 'INPUT_BUDGET';
      omitted.push({ item: `diff:${f.path}${f.diff === 'PARTIAL' ? ` (${all.length - f.hunks.length} hunks)` : ''}`, reason: 'INPUT_BUDGET' });
    }
  }
  payload.files = files;
  if (omitted.some((o) => o.item.startsWith('diff:'))) {
    incomplete = true;
    limitations.push('review scope reduced: some file diffs were not sent (see omitted)');
  }

  const safe = redactValue(payload);
  const evidenceJson = JSON.stringify(safe);
  const user = userMessage(evidenceJson);
  const inputTokens = countTokensUpperBound(system) + countTokensUpperBound(user) + countTokensUpperBound(JSON.stringify(schema));
  const evidenceHash = sha256(stableStringify(safe));

  const refIndex: RefIndex = { exact: new Set<string>(['spec']), hunks: new Map() };
  for (const c of safe.task.acceptanceCriteria) refIndex.exact.add(c.ref);
  for (const c of safe.checks) refIndex.exact.add(c.ref);
  for (const e of safe.events) refIndex.exact.add(e.ref);
  for (const nte of safe.humanNotes) refIndex.exact.add(nte.ref);
  for (const m of safe.humanMarks) refIndex.exact.add(m.ref);
  if (safe.claudeSelfReport) refIndex.exact.add(safe.claudeSelfReport.ref).add(safe.claudeSelfReport.eventRef);
  for (const f of safe.files) {
    refIndex.exact.add(f.ref);
    if (f.hunks.length) {
      refIndex.hunks.set(
        f.path,
        f.hunks.map((h) => {
          const m = /:L(\d+)-L(\d+)$/.exec(h.ref) as RegExpExecArray;
          return [Number(m[1]), Number(m[2])] as [number, number];
        }),
      );
    }
  }

  const manifest: Manifest = {
    evidenceHash,
    kind,
    projectId: task.projectId,
    taskId: task.id,
    ...(run ? { runId: run.id } : {}),
    included: {
      spec: true,
      checks: safe.checks.length,
      events: safe.events.length,
      humanNotes: safe.humanNotes.length,
      selfReport: Boolean(safe.claudeSelfReport),
      files: safe.files.map((f) => ({ path: f.path, diff: f.diff, hunks: f.hunks.length })),
    },
    omitted,
    limitations: [...safe.limitations],
    evidenceIncomplete: incomplete,
    inputTokens,
    maxInputTokens: opts.maxInputTokens,
  };

  return {
    payload: safe,
    evidenceHash,
    manifest,
    refIndex,
    inputTokens,
    evidenceIncomplete: incomplete,
    specHash,
    worktreeTreeHash: worktreeTree,
    request: { system, user, schema },
  };
} // prettier-ignore
