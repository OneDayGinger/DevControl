import fs from 'node:fs';
import path from 'node:path';
import type { ProjectConfig } from '../config/schema.js';
import type { Task } from '../domain/task.js';

/**
 * Run preflight (DC-V2-01). Computed from the project's own configuration *before* Claude is
 * launched, so missing prerequisites are diagnosed before spending a paid Claude invocation.
 * Only definitively missing required host executables block; build wrappers and SDKs that
 * the task may provision result in WARN instead of making source-only development impossible.
 *
 * This is a policy/readiness summary, not a security boundary: it never relaxes
 * allowedTools/disallowedTools, never shells out to probe arbitrary commands, and never reads
 * or exposes environment variable *values* or absolute user paths. "PASS" here only means
 * "the thing DevControl can check locally looks ready" — it does not confirm Claude itself will
 * succeed, and a BLOCK here is not an OS sandbox.
 */

export const PREFLIGHT_STATUSES = ['PASS', 'WARN', 'BLOCK', 'UNKNOWN'] as const;
export type PreflightStatus = (typeof PREFLIGHT_STATUSES)[number];

export type RunPreflightCheck = {
  id: string;
  /** Required checks can block the run; optional (allowed-but-not-verified) ones never do. */
  required: boolean;
  status: PreflightStatus;
  detail: string;
  remedy?: string;
};

export type RunPreflightResult = {
  runId: string;
  taskId: string;
  projectId: string;
  branchName: string;
  baseRef: string;
  baseCommit: string;
  os: { platform: NodeJS.Platform; shellDisplay: string };
  model?: string;
  permissionMode: string;
  allowedTools: string[];
  disallowedTools: string[];
  verificationCommandNames: string[];
  checks: RunPreflightCheck[];
  /** Worst status across every check (informational; see `blocked` for the actual gate). */
  status: PreflightStatus;
  /** True when a required check is BLOCK: the caller must not start Claude. */
  blocked: boolean;
};

const worst = (checks: RunPreflightCheck[]): PreflightStatus =>
  checks.some((c) => c.status === 'BLOCK')
    ? 'BLOCK'
    : checks.some((c) => c.status === 'WARN')
      ? 'WARN'
      : checks.some((c) => c.status === 'UNKNOWN')
        ? 'UNKNOWN'
        : 'PASS';

/** Shell used for argv the way DevControl spawns it: never implicit, always explicit argv. */
function shellDisplay(platform: NodeJS.Platform): string {
  return platform === 'win32'
    ? 'cmd.exe (only when a verification command explicitly spawns it; DevControl never wraps argv in a shell)'
    : '/bin/sh (only when a verification command explicitly spawns it; DevControl never wraps argv in a shell)';
}

/** Resolve one literal binary/path. No arbitrary command execution or shell expansion. */
function executableExists(name: string, cwd: string, env: NodeJS.ProcessEnv, cmdCwdLookup = false): boolean {
  if (!name) return false;
  const winExts = ['', '.exe', '.cmd', '.bat'];
  const exts = process.platform === 'win32' && !path.extname(name) ? winExts : [''];
  const isFile = (candidate: string): boolean => {
    try {
      const info = fs.statSync(candidate);
      if (!info.isFile()) return false;
      if (process.platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (/[\\/]/.test(name) || name.startsWith('.')) {
    const base = path.isAbsolute(name) ? name : path.join(cwd, name);
    return exts.some((ext) => isFile(base + ext));
  }
  if (cmdCwdLookup && exts.some((ext) => isFile(path.join(cwd, name + ext)))) return true;
  const pathVar = env.PATH ?? env.Path ?? '';
  return pathVar.split(path.delimiter).filter(Boolean).some((dir) =>
    exts.some((ext) => isFile(path.join(dir, name + ext))),
  );
}

type ExecutableProbe = { status: PreflightStatus; detail: string; remedy?: string; gradle: boolean };

/** cmd /c supports a single simple command, not arbitrary shell expressions. */
function cmdTarget(argv: string[]): { target: string; args: string[] } | undefined {
  let i = 1;
  while (i < argv.length && ['/d', '/s'].includes((argv[i] ?? '').toLowerCase())) i++;
  if ((argv[i] ?? '').toLowerCase() !== '/c') return undefined;
  const parts = argv.slice(i + 1);
  if (parts.length === 0) return undefined;
  let words = parts;
  if (parts.length === 1) {
    // cmd.exe /c "npm run test" is common, but do not interpret quotes/expansions.
    if (!/^[a-zA-Z0-9_./\\:-]+(?: [a-zA-Z0-9_./\\:-]+)*$/.test(parts[0] ?? '')) return undefined;
    words = (parts[0] ?? '').split(' ');
  }
  if (words.some((v) => /[&|<>^%!`$\r\n]/.test(v))) return undefined;
  return { target: words[0] ?? '', args: words.slice(1) };
}

function probeVerification(argv: string[], cwd: string, env: NodeJS.ProcessEnv): ExecutableProbe {
  const launcher = argv[0] ?? '';
  const base = path.basename(launcher).toLowerCase();
  if (!executableExists(launcher, cwd, env)) {
    // Gradle wrappers are commonly created as part of a new-project Task. Do not
    // gate bootstrapping before Claude has had the chance to create the wrapper.
    const bootstrap = /^gradlew(\.bat)?$/.test(base);
    return {
      status: bootstrap ? 'WARN' : 'BLOCK',
      detail: bootstrap
        ? 'Gradle wrapper is absent from the run workspace; it may be created by the task'
        : `required verification executable "${base}" was not found`,
      remedy: bootstrap ? 'ensure the task creates its Gradle wrapper and independently verify afterward' : 'install or configure the required verification executable',
      gradle: bootstrap,
    };
  }

  let target = launcher;
  let args = argv.slice(1);
  if (base === 'cmd.exe' || base === 'cmd') {
    const parsed = cmdTarget(argv);
    if (!parsed) {
      return { status: 'UNKNOWN', detail: 'cmd.exe command structure is not a supported simple /c invocation; target readiness cannot be proven', gradle: false };
    }
    target = parsed.target;
    args = parsed.args;
  } else if (/^(?:powershell(?:\.exe)?|pwsh(?:\.exe)?|sh|bash)$/.test(base)) {
    return { status: 'UNKNOWN', detail: `shell launcher "${base}" is installed; nested verification command has not been inspected`, gradle: false };
  }

  const targetBase = path.basename(target).toLowerCase();
  const gradle = /^gradlew(?:\.bat)?$/.test(targetBase);
  if (!executableExists(target, cwd, env, base === 'cmd.exe' || base === 'cmd')) {
    // A missing nested command is never PASS, but should not block tasks whose
    // objective is to create it (e.g. the initial Android project scaffold).
    return {
      status: gradle ? 'WARN' : 'BLOCK',
      detail: `verification launcher exists but its target "${targetBase}" is missing from the run workspace/PATH`,
      remedy: 'create or install the target before independent verification',
      gradle,
    };
  }

  if (/^(?:npm|npm\.cmd|npm\.exe)$/.test(targetBase) && (args[0] === 'run' || args[0] === 'test')) {
    const scriptName = args[0] === 'test' ? 'test' : args[1];
    if (!scriptName || !/^[a-zA-Z0-9_:-]+$/.test(scriptName)) {
      return { status: 'UNKNOWN', detail: 'npm run target script could not be identified safely', gradle: false };
    }
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> };
      if (typeof pkg.scripts?.[scriptName] !== 'string') {
        return {
          status: 'WARN',
          detail: `npm is installed but script "${scriptName}" is missing from the workspace package.json`,
          remedy: 'define the script before independent verification',
          gradle: false,
        };
      }
    } catch {
      return { status: 'UNKNOWN', detail: 'npm is installed but the workspace package.json could not be inspected', gradle: false };
    }
  }

  return { status: 'PASS', detail: `verification target "${targetBase}" is present in the run environment (execution not attempted)`, gradle };
}

/** A configured SDK path must exist and contain SDK components, not just be set. */
function androidSdkCheck(workspacePath: string, env: NodeJS.ProcessEnv): RunPreflightCheck {
  const locations: string[] = [];
  for (const key of ['ANDROID_HOME', 'ANDROID_SDK_ROOT'] as const) {
    if (env[key]) locations.push(env[key]);
  }
  const propertiesFile = path.join(workspacePath, 'local.properties');
  if (fs.existsSync(propertiesFile)) {
    try {
      const properties = fs.readFileSync(propertiesFile, 'utf8');
      const row = properties.split(/\r?\n/).find((v) => /^\s*sdk\.dir\s*[=:]/.test(v));
      if (row) {
        const encoded = row.replace(/^\s*sdk\.dir\s*[=:]\s*/, '').trim();
        const decoded = encoded.replace(/\\:/g, ':').replace(/\\\\/g, '\\');
        if (decoded) locations.unshift(decoded);
      }
    } catch {
      // A malformed/unreadable local.properties is not evidence of readiness.
    }
  }
  const valid = locations.some((location) => {
    try {
      return fs.statSync(location).isDirectory() &&
        fs.statSync(path.join(location, 'platforms')).isDirectory() &&
        fs.statSync(path.join(location, 'build-tools')).isDirectory();
    } catch {
      return false;
    }
  });
  return {
    id: 'android-sdk',
    // The SDK may be provisioned during a bootstrap task or by the verifier.
    // Warn before Claude rather than falsely blocking source-only work.
    required: false,
    status: valid ? 'PASS' : 'WARN',
    detail: valid
      ? 'Android SDK directory and core components are present in the run environment (no build attempted)'
      : locations.length
        ? 'Android SDK configuration exists, but no configured location contains platforms and build-tools directories'
        : 'No usable Android SDK configuration was found in the run workspace/environment',
    ...(valid ? {} : { remedy: 'configure a real SDK location in the run environment or run workspace local.properties before independent Android verification' }),
  };
}

/** Extracts the leading command token from a `Bash(<prefix>...)` permission pattern, if any. */
function bashToolCommandToken(pattern: string): string | undefined {
  const m = /^Bash\((.*)\)$/.exec(pattern);
  if (!m) return undefined;
  const inner = (m[1] ?? '').trim();
  if (inner === '*' || inner === '') return undefined;
  const withoutWildcard = inner.replace(/:\*$/, '').trim();
  return withoutWildcard.split(/\s+/)[0];
}

export type ComputeRunPreflightOptions = {
  runId: string;
  task: Pick<Task, 'id' | 'projectId'>;
  project: ProjectConfig;
  branchName: string;
  baseRef: string;
  baseCommit: string;
  /** Parent environment; only variable *names* are ever placed in check details, never values. */
  env: NodeJS.ProcessEnv;
  /** Actual run worktree used by verification; defaults to repoPath in isolated unit tests. */
  worktreePath?: string;
};

/**
 * Computes the full preflight summary for one run. Pure and synchronous (no spawning, no
 * network): checks use the actual worktree where the run will execute. The worktree must
 * already exist; no Claude process is started by this inspection.
 */
export function computeRunPreflight(o: ComputeRunPreflightOptions): RunPreflightResult {
  const checks: RunPreflightCheck[] = [];
  const claude = o.project.claude;
  const cwd = o.worktreePath ?? o.project.repoPath;
  const requiredNames = new Set(
    o.project.verification.commands.map((c) => path.basename(c.run[0] ?? '').toLowerCase()),
  );

  let androidChecked = false;
  for (const c of o.project.verification.commands) {
    const checked = probeVerification(c.run, cwd, o.env);
    checks.push({
      id: `verify:${c.name}`,
      required: true,
      status: checked.status,
      detail: `approved verification command "${c.name}": ${checked.detail}`,
      ...(checked.remedy ? { remedy: checked.remedy } : {}),
    });
    if (checked.gradle && !androidChecked) {
      androidChecked = true;
      checks.push(androidSdkCheck(cwd, o.env));
    }
  }

  // Optional: tools Claude is merely *allowed* to try, not gated by a DevControl verification
  // command. Missing here is informational (WARN), never a reason to block the run.
  for (const pattern of claude.allowedTools) {
    const token = bashToolCommandToken(pattern);
    if (token === undefined) {
      if (pattern === 'Bash(*)') {
        checks.push({
          id: `tool:${pattern}`,
          required: false,
          status: 'WARN',
          detail: 'allowedTools grants unrestricted Bash; preflight cannot enumerate specific executables for it',
        });
      }
      continue;
    }
    const base = path.basename(token).toLowerCase();
    if (requiredNames.has(base)) continue; // already covered above as a required check
    const exists = executableExists(token, cwd, o.env);
    checks.push({
      id: `tool:${token}`,
      required: false,
      status: exists ? 'PASS' : 'WARN',
      detail: exists
        ? `allowed tool executable "${base}" is available`
        : `allowed tool executable "${base}" was not found; this does not block the run, but Claude may hit a tool error if it tries to use it`,
    });
  }

  // Contradictions between the project's own settings: report, never silently resolve.
  const overlap = claude.allowedTools.filter((t) => claude.disallowedTools.includes(t));
  if (overlap.length) {
    checks.push({
      id: 'tool-contradiction',
      required: false,
      status: 'WARN',
      detail: `pattern(s) appear in both allowedTools and disallowedTools (the CLI denies first): ${overlap.join(', ')}`,
    });
  }
  if (claude.permissionMode === 'bypassPermissions') {
    checks.push({
      id: 'permission-mode',
      required: false,
      status: 'WARN',
      detail:
        'permissionMode is "bypassPermissions": Claude Code will not prompt for any tool use. disallowedTools and protected-path deny rules are still passed to the CLI, but there is no interactive confirmation fallback if they are misconfigured.',
    });
  }
  if (o.project.verification.commands.length === 0) {
    checks.push({
      id: 'no-verification-commands',
      required: false,
      status: 'WARN',
      detail:
        'project.yaml defines no verification.commands; DevControl cannot independently confirm PASS/FAIL for anything Claude claims to have tested',
    });
  }

  return {
    runId: o.runId,
    taskId: o.task.id,
    projectId: o.task.projectId,
    branchName: o.branchName,
    baseRef: o.baseRef,
    baseCommit: o.baseCommit,
    os: { platform: process.platform, shellDisplay: shellDisplay(process.platform) },
    model: claude.model,
    permissionMode: claude.permissionMode,
    allowedTools: claude.allowedTools,
    disallowedTools: claude.disallowedTools,
    verificationCommandNames: o.project.verification.commands.map((c) => c.name),
    checks,
    status: worst(checks),
    blocked: checks.some((c) => c.required && c.status === 'BLOCK'),
  };
}

/**
 * The project-specific permission guidance handed to Claude in its prompt, built from the same
 * preflight result so the guidance text and the enforced settings can never drift apart.
 */
export function buildPermissionGuidance(result: RunPreflightResult): string {
  const lines: string[] = [
    "Project permission guidance (from this project's own configuration; DevControl does not relax it for this run):",
    `- Model: ${result.model ?? 'CLI default'}; permission mode: ${result.permissionMode}.`,
    result.allowedTools.length
      ? `- Allowed tools: ${result.allowedTools.join(', ')}.`
      : '- No tools are explicitly allow-listed beyond Claude Code defaults.',
    result.disallowedTools.length
      ? `- Disallowed tools: ${result.disallowedTools.join(', ')}.`
      : "- No tools are explicitly deny-listed beyond DevControl's protected-path rules.",
    result.verificationCommandNames.length
      ? `- DevControl independently verifies these checks (names only): ${result.verificationCommandNames.join(', ')}. These names do NOT grant Bash permission.`
      : '- This project has no approved verification.commands; DevControl cannot turn a self-reported test result into a verified PASS.',
    '- Execute verification yourself only if allowedTools permits the exact Bash command and disallowedTools does not deny it. In particular, Bash(npm run:*) may permit `npm run test` but not `npm test` or `npx vitest`.',
    '- Do not use Bash to reach a denied goal another way: no shell chaining/piping/redirection, no network access, no reading or writing paths outside this worktree, no `git commit`/`git push`/branch changes, unless a rule above explicitly allows it. Use the Edit/Write/MultiEdit tools for file changes.',
    '- If a command or tool is denied or missing, do not retry it with different syntax or a workaround. Stop attempting that denied action and report the gap in your final summary. Continue other permitted work if it can still satisfy the task; do not work around the denial.',
  ];
  const notable = result.checks.filter((c) => c.status === 'WARN' || c.status === 'BLOCK');
  if (notable.length) {
    lines.push(`- Environment notes: ${notable.map((c) => c.detail).join(' | ')}`);
  }
  return lines.join('\n');
}
