import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DevControlError } from '../util/errors.js';
import { redactString } from '../util/redact.js';
import { resolveExecutionLimits } from './execution-policy.js';

/** How to launch the Claude CLI without a shell. */
export type ClaudeExecutable = {
  command: string;
  /** Arguments placed before Claude's own arguments (e.g. the script path when run through node). */
  argsPrefix: string[];
  /** Human-readable description for logs. */
  display: string;
};

export type PermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'auto';

export type ClaudeRunOptions = {
  cwd: string;
  prompt: string;
  model?: string;
  permissionMode: PermissionMode;
  allowedTools: string[];
  disallowedTools: string[];
  maxTurns?: number;
  /** Native CLI spend ceiling; measured after model responses, not exact invoice protection. */
  maxBudgetUsd?: number;
  /** DC-V2-02: absolute path to a Claude Code `--settings` file (additive; never replaces user/project settings). */
  settingsFile?: string;
  /** Extra variables (names AND values) for the child. Only names are ever logged. */
  extraEnv: Record<string, string>;
  /** Names of parent-environment variables to pass through in addition to the base allow-list. */
  passEnv: string[];
  /** Phase 5 execution boundary hooks (isolated profiles). */
  boundary?: {
    transformEnv?: (env: Record<string, string>) => Record<string, string>;
    launch?: (claudeArgs: string[]) => { command: string; args: string[] };
  };
};

export type ClaudeExit = { code: number | null; signal: NodeJS.Signals | null };

export type ClaudeProcess = {
  pid: number;
  stdout: NodeJS.ReadableStream;
  stderr: NodeJS.ReadableStream;
  /** Resolves once the process has exited and its stdio streams are closed. */
  exited: Promise<ClaudeExit>;
  /** Spawn arguments and environment variable NAMES (never values). */
  invocation: { command: string; args: string[]; envNames: string[]; cwd: string };
};

export type PreflightResult = { version: string; auth: 'ok' | 'skipped' | 'api-key' };

/** Abstraction so tests (and future runners) can replace the real CLI. */
export interface ClaudeAdapter {
  preflight(): Promise<PreflightResult>;
  start(options: ClaudeRunOptions): Promise<ClaudeProcess>;
}

/** Environment variables Claude Code needs to work; everything else is withheld. */
// prettier-ignore
export const BASE_ENV_ALLOWLIST = [
  // OS / shell basics
  'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'SystemDrive', 'windir', 'COMSPEC', 'ComSpec',
  'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'PROGRAMDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles',
  'USER', 'USERNAME', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'SHELL', 'TZ',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
  // Network
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS',
  // Claude Code
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL',
  'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_GIT_BASH_PATH', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX',
];

/**
 * Never passed to Claude (or verification commands), whatever passEnv says: the Supervisor's
 * OpenAI credentials and DevControl's own GPT settings.
 */
export const ENV_DENYLIST = /^(OPENAI_|AZURE_OPENAI_|DEVCONTROL_GPT_|DEVCONTROL_SUPERVISOR_)/i;

export function buildChildEnv(
  parent: NodeJS.ProcessEnv,
  passEnv: string[],
  extra: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of [...BASE_ENV_ALLOWLIST, ...passEnv]) {
    if (ENV_DENYLIST.test(name)) continue;
    const value = parent[name];
    if (value !== undefined) env[name] = value;
  }
  for (const [k, v] of Object.entries(extra)) if (!ENV_DENYLIST.test(k)) env[k] = v;
  return env;
}

export function buildClaudeArgs(
  o: Pick<
    ClaudeRunOptions,
    'model' | 'permissionMode' | 'allowedTools' | 'disallowedTools' | 'maxTurns' | 'maxBudgetUsd' | 'settingsFile'
  >,
): string[] {
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', o.permissionMode];
  if (o.model) args.push('--model', o.model);
  const limits = resolveExecutionLimits(o);
  if (limits.maxTurns !== undefined) args.push('--max-turns', String(limits.maxTurns));
  if (limits.maxBudgetUsd !== undefined) args.push('--max-budget-usd', String(limits.maxBudgetUsd));
  if (o.allowedTools.length) args.push('--allowedTools', ...o.allowedTools);
  if (o.disallowedTools.length) args.push('--disallowedTools', ...o.disallowedTools);
  // DC-V2-02: additional settings (the PreToolUse guard hook), loaded on top of user/project
  // settings — this never replaces --allowedTools/--disallowedTools above or existing hooks.
  if (o.settingsFile) args.push('--settings', o.settingsFile);
  return args;
}

/** Turns protected repo paths into Claude permission deny rules for the editing tools. */
export function protectedPathRules(patterns: string[]): string[] {
  return patterns.flatMap((p) =>
    ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].map((tool) => `${tool}(${p})`),
  );
}

// ---------------------------------------------------------------------------
// Executable resolution
// ---------------------------------------------------------------------------

const SCRIPT_EXT = /\.(c|m)?js$/i;
const STDIO_DRAIN_MS = 3000;

function fromFile(file: string): ClaudeExecutable {
  if (SCRIPT_EXT.test(file))
    return { command: process.execPath, argsPrefix: [file], display: `node ${file}` };
  if (/\.(cmd|bat)$/i.test(file)) {
    const target = resolveCmdShim(file);
    if (target) return fromFile(target);
    throw new DevControlError(
      'CLAUDE_NOT_EXECUTABLE',
      `Cannot run ${file} without a shell; point DEVCONTROL_CLAUDE_PATH at claude.exe or cli.js`,
    );
  }
  return { command: file, argsPrefix: [], display: file };
}

/** npm-generated .cmd shims reference the real binary as "%dp0%\...". */
export function resolveCmdShim(cmdFile: string): string | undefined {
  const text = fs.readFileSync(cmdFile, 'utf8');
  const re = /"%~?dp0%?\\([^"]+?\.(?:exe|c?m?js))"/gi;
  for (const m of text.matchAll(re)) {
    const candidate = path.join(path.dirname(cmdFile), m[1] as string);
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function resolveClaudeExecutable(
  explicitPath: string | undefined,
  env: NodeJS.ProcessEnv,
): ClaudeExecutable {
  if (explicitPath) {
    if (!fs.existsSync(explicitPath)) {
      throw new DevControlError(
        'CLAUDE_NOT_FOUND',
        `Claude CLI not found at DEVCONTROL_CLAUDE_PATH=${explicitPath}`,
      );
    }
    return fromFile(explicitPath);
  }
  const pathVar = env.PATH ?? env.Path ?? '';
  const names = process.platform === 'win32' ? ['claude.exe', 'claude.cmd', 'claude.bat'] : ['claude'];
  for (const dir of pathVar.split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return fromFile(candidate);
    }
  }
  throw new DevControlError(
    'CLAUDE_NOT_FOUND',
    'Claude Code CLI not found on PATH. Install it (npm i -g @anthropic-ai/claude-code) or set DEVCONTROL_CLAUDE_PATH.',
  );
}

// ---------------------------------------------------------------------------
// Real adapter
// ---------------------------------------------------------------------------

type ExecResult = { code: number | null; stdout: string; stderr: string; error?: NodeJS.ErrnoException };

function execCapture(
  command: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs: number,
): Promise<ExecResult> {
  return new Promise((resolve) => {
    try {
      execFile(
        command,
        args,
        { env, timeout: timeoutMs, windowsHide: true, shell: false },
        (error, stdout, stderr) => {
          const err = error as (NodeJS.ErrnoException & { code?: string | number }) | null;
          resolve({
            code: err ? (typeof err.code === 'number' ? err.code : null) : 0,
            stdout: String(stdout),
            stderr: String(stderr),
            error: err && typeof err.code === 'string' ? err : undefined,
          });
        },
      );
    } catch (err) {
      // Windows throws synchronously (e.g. "spawn UNKNOWN") for files that are not executables.
      resolve({ code: null, stdout: '', stderr: '', error: err as NodeJS.ErrnoException });
    }
  });
}

function spawnFailure(err: NodeJS.ErrnoException, display: string): DevControlError {
  if (err.code === 'ENOENT')
    return new DevControlError('CLAUDE_NOT_FOUND', `Claude CLI not found: ${display}`);
  if (err.code === 'EACCES' || err.code === 'EPERM') {
    return new DevControlError(
      'CLAUDE_NOT_EXECUTABLE',
      `Claude CLI is not executable (${err.code}): ${display}`,
    );
  }
  return new DevControlError(
    'CLAUDE_NOT_EXECUTABLE',
    `Cannot start Claude CLI (${err.code ?? err.message}): ${display}`,
  );
}

export type ClaudeCliAdapterOptions = {
  claudePath?: string;
  skipAuthCheck: boolean;
  env?: NodeJS.ProcessEnv;
  preflightTimeoutMs?: number;
};

export class ClaudeCliAdapter implements ClaudeAdapter {
  private readonly env: NodeJS.ProcessEnv;
  constructor(private readonly options: ClaudeCliAdapterOptions) {
    this.env = options.env ?? process.env;
  }

  executable(): ClaudeExecutable {
    return resolveClaudeExecutable(this.options.claudePath, this.env);
  }

  /** Verifies the CLI exists, runs, and is authenticated — before any run state is touched. */
  async preflight(): Promise<PreflightResult> {
    const exe = this.executable();
    const env = buildChildEnv(this.env, [], {});
    const timeout = this.options.preflightTimeoutMs ?? 30_000;

    const version = await execCapture(exe.command, [...exe.argsPrefix, '--version'], env, timeout);
    if (version.error) throw spawnFailure(version.error, exe.display);
    if (version.code !== 0) {
      throw new DevControlError(
        'CLAUDE_NOT_EXECUTABLE',
        `\`claude --version\` failed (exit ${version.code}): ${redactString(version.stderr.trim()).slice(0, 500)}`,
      );
    }
    const versionText = version.stdout.trim();
    if (this.options.skipAuthCheck) return { version: versionText, auth: 'skipped' };
    if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) return { version: versionText, auth: 'api-key' };

    const auth = await execCapture(
      exe.command,
      [...exe.argsPrefix, 'auth', 'status', '--json'],
      env,
      timeout,
    );
    if (auth.error) throw spawnFailure(auth.error, exe.display);
    let loggedIn: boolean;
    try {
      loggedIn = (JSON.parse(auth.stdout) as { loggedIn?: boolean }).loggedIn === true;
    } catch {
      loggedIn = false;
    }
    if (!loggedIn || auth.code !== 0) {
      throw new DevControlError(
        'CLAUDE_AUTH_FAILED',
        'Claude Code is not authenticated. Run `claude auth login` (or set ANTHROPIC_API_KEY) and retry.',
      );
    }
    return { version: versionText, auth: 'ok' };
  }

  async start(options: ClaudeRunOptions): Promise<ClaudeProcess> {
    if (!fs.existsSync(options.cwd) || !fs.statSync(options.cwd).isDirectory()) {
      throw new DevControlError('WORKSPACE_ERROR', `Working directory does not exist: ${options.cwd}`);
    }
    let exe = this.executable();
    let args = [...exe.argsPrefix, ...buildClaudeArgs(options)];
    let env = buildChildEnv(this.env, options.passEnv, options.extraEnv);
    if (options.boundary?.transformEnv) env = options.boundary.transformEnv(env);
    if (options.boundary?.launch) {
      const l = options.boundary.launch(buildClaudeArgs(options));
      exe = { command: l.command, argsPrefix: [], display: l.command };
      args = l.args;
    }

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(exe.command, args, {
        cwd: options.cwd,
        env,
        shell: false,
        windowsHide: true,
        // POSIX: own process group so stop can signal the whole tree (see process-manager.ts).
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      throw spawnFailure(err as NodeJS.ErrnoException, exe.display);
    }

    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', (err) => reject(spawnFailure(err, exe.display)));
    });

    const exited = new Promise<ClaudeExit>((resolve) => {
      child.once('close', (code, signal) => resolve({ code, signal }));
      // A surviving grandchild can keep stdout open forever; don't wait for 'close' indefinitely.
      child.once('exit', (code, signal) => {
        setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          resolve({ code, signal });
        }, STDIO_DRAIN_MS).unref();
      });
    });
    // Errors after spawn (e.g. EPIPE on stdin) must not crash the daemon.
    child.on('error', () => {});
    child.stdin.on('error', () => {});
    child.stdin.end(options.prompt, 'utf8');

    return {
      pid: child.pid as number,
      stdout: child.stdout,
      stderr: child.stderr,
      exited,
      invocation: { command: exe.command, args, envNames: Object.keys(env).sort(), cwd: options.cwd },
    };
  }
}
