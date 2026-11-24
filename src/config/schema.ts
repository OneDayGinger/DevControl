import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { parse as parseYaml } from 'yaml';
import { ConfigError } from '../util/errors.js';
import { workspaceRoot } from '../git/workspace-layout.js';
import { formatZodIssues } from '../util/zod.js';

const booleanFromEnv = z
  .enum(['true', 'false', '1', '0', 'yes', 'no'], {
    error: 'must be one of true|false|1|0|yes|no',
  })
  .transform((v) => v === 'true' || v === '1' || v === 'yes');

/** Built-in operational ceilings (Phase 5). Configuration may only tighten them. */
export const RESOURCE_DEFAULTS = {
  minFreeDiskMb: 1024,
  maxWorkspaceMb: 4096,
  maxEventsPerRun: 200_000,
  maxDbMb: 8192,
  maxChildProcesses: 256,
  sampleMs: 15_000,
} as const;

const intFromEnv = (min: number, max: number) =>
  z
    .string()
    .regex(/^\d+$/, 'must be a non-negative integer')
    .transform(Number)
    .pipe(z.number().int().min(min).max(max));

/** Raw environment variables understood by DevControl. Everything is optional. */
export const EnvSchema = z.object({
  DEVCONTROL_HOME: z.string().min(1).optional(),
  DEVCONTROL_DB_PATH: z.string().min(1).optional(),
  DEVCONTROL_PORT: intFromEnv(0, 65535).optional(),
  DEVCONTROL_CLAUDE_PATH: z.string().min(1).optional(),
  DEVCONTROL_DEFAULT_TIMEOUT_SECONDS: intFromEnv(1, 7 * 24 * 3600).optional(),
  DEVCONTROL_STOP_GRACE_MS: intFromEnv(0, 600_000).optional(),
  DEVCONTROL_SKIP_AUTH_CHECK: booleanFromEnv.optional(),
  DEVCONTROL_LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).optional(),
  DEVCONTROL_SSE_HEARTBEAT_MS: intFromEnv(100, 600_000).optional(),
  DEVCONTROL_AUTOMATION: z.enum(['on', 'off'], { error: 'must be on or off' }).optional(),
  // ---- Phase 5 ----
  /** Execution boundary: host (HOST_RESTRICTED, not a sandbox) or docker (ISOLATED, must pass its probe). */
  DEVCONTROL_ISOLATION: z.enum(['host', 'docker'], { error: 'must be host or docker' }).optional(),
  DEVCONTROL_ISOLATION_IMAGE: z.string().min(1).max(200).optional(),
  DEVCONTROL_ISOLATION_NETWORK: z.enum(['none', 'bridge']).optional(),
  /** Resource limits: values may only make the built-in defaults stricter. */
  DEVCONTROL_MIN_FREE_DISK_MB: intFromEnv(RESOURCE_DEFAULTS.minFreeDiskMb, 10_000_000).optional(),
  DEVCONTROL_MAX_WORKSPACE_MB: intFromEnv(1, RESOURCE_DEFAULTS.maxWorkspaceMb).optional(),
  DEVCONTROL_MAX_EVENTS_PER_RUN: intFromEnv(10, RESOURCE_DEFAULTS.maxEventsPerRun).optional(),
  DEVCONTROL_MAX_DB_MB: intFromEnv(1, RESOURCE_DEFAULTS.maxDbMb).optional(),
  DEVCONTROL_MAX_CHILD_PROCESSES: intFromEnv(1, RESOURCE_DEFAULTS.maxChildProcesses).optional(),
  DEVCONTROL_RESOURCE_SAMPLE_MS: intFromEnv(200, 600_000).optional(),
});

export type ResourceLimits = {
  minFreeDiskMb: number;
  maxWorkspaceMb: number;
  maxEventsPerRun: number;
  maxDbMb: number;
  maxChildProcesses: number;
  sampleMs: number;
};

export type IsolationConfig = { profile: 'host' | 'docker'; image?: string; network: 'none' | 'bridge' };

export type AppConfig = {
  home: string;
  projectsDir: string;
  tasksDir: string;
  dataDir: string;
  dbPath: string;
  worktreesDir: string;
  daemonInfoPath: string;
  daemonLogPath: string;
  port: number;
  claudePath?: string;
  defaultTimeoutSeconds: number;
  stopGraceMs: number;
  skipAuthCheck: boolean;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  sseHeartbeatMs: number;
  /** Phase 4 feature flag: automation plans may only be activated when on (default off). */
  automationEnabled: boolean;
  /** Local dashboard login key (separate from the daemon bearer token). */
  uiSecretPath: string;
  /** Phase 5: local backups (restricted permissions, never contain API keys or login tokens). */
  backupsDir: string;
  resources: ResourceLimits;
  isolation: IsolationConfig;
};

export const DEFAULT_PORT = 47821;

/** Real, long-form path when it exists (expands Windows 8.3 short names); otherwise unchanged. */
export function canonicalPath(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

/** Minimal KEY=VALUE reader for `<home>/.env` (comments, quotes); never throws. */
function readHomeDotEnv(home: string): Record<string, string> {
  try {
    const out: Record<string, string> = {};
    for (const line of fs.readFileSync(path.join(home, '.env'), 'utf8').split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (m) out[m[1] as string] = (m[2] as string).replace(/^(['"])(.*)\1$/, '$2');
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Builds the application configuration from environment variables.
 * Never needs API keys: Claude authentication is checked lazily, only when a run starts.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): AppConfig {
  // Only look at our own variables; empty strings are treated as unset.
  const relevant: Record<string, string> = {};
  for (const key of Object.keys(EnvSchema.shape)) {
    const value = env[key];
    if (value !== undefined && value !== '') relevant[key] = value;
  }
  // Phase 5 settings may also live in <home>/.env (the real environment wins).
  const homeGuess = path.resolve(cwd, relevant.DEVCONTROL_HOME ?? '.');
  for (const [k, v] of Object.entries(readHomeDotEnv(homeGuess))) {
    if (
      /^DEVCONTROL_(ISOLATION|ISOLATION_IMAGE|ISOLATION_NETWORK|MIN_FREE_DISK_MB|MAX_WORKSPACE_MB|MAX_EVENTS_PER_RUN|MAX_DB_MB|MAX_CHILD_PROCESSES|RESOURCE_SAMPLE_MS)$/.test(
        k,
      ) &&
      relevant[k] === undefined &&
      v !== ''
    )
      relevant[k] = v;
  }
  const parsed = EnvSchema.safeParse(relevant);
  if (!parsed.success) {
    throw new ConfigError(`Invalid environment configuration:\n${formatZodIssues(parsed.error)}`);
  }
  const e = parsed.data;
  // Canonical long path: Windows 8.3 short names (e.g. C:\Users\ABCDEF~1) make Claude Code's
  // permission checks reject every file operation inside the worktree.
  const home = canonicalPath(path.resolve(cwd, e.DEVCONTROL_HOME ?? '.'));
  const dataDir = path.join(home, 'data');
  return {
    home,
    projectsDir: path.join(home, 'projects'),
    tasksDir: path.join(home, 'tasks'),
    dataDir,
    dbPath: e.DEVCONTROL_DB_PATH
      ? path.resolve(home, e.DEVCONTROL_DB_PATH)
      : path.join(dataDir, 'devcontrol.db'),
    worktreesDir: path.join(workspaceRoot(home), 'worktrees'),
    daemonInfoPath: path.join(dataDir, 'daemon.json'),
    daemonLogPath: path.join(dataDir, 'daemon.log'),
    port: e.DEVCONTROL_PORT ?? DEFAULT_PORT,
    claudePath: e.DEVCONTROL_CLAUDE_PATH ? path.resolve(home, e.DEVCONTROL_CLAUDE_PATH) : undefined,
    defaultTimeoutSeconds: e.DEVCONTROL_DEFAULT_TIMEOUT_SECONDS ?? 3600,
    stopGraceMs: e.DEVCONTROL_STOP_GRACE_MS ?? 5000,
    skipAuthCheck: e.DEVCONTROL_SKIP_AUTH_CHECK ?? false,
    logLevel: e.DEVCONTROL_LOG_LEVEL ?? 'info',
    sseHeartbeatMs: e.DEVCONTROL_SSE_HEARTBEAT_MS ?? 15_000,
    automationEnabled: e.DEVCONTROL_AUTOMATION === 'on',
    uiSecretPath: path.join(dataDir, 'ui-secret'),
    backupsDir: path.join(home, 'backups'),
    resources: {
      minFreeDiskMb: e.DEVCONTROL_MIN_FREE_DISK_MB ?? RESOURCE_DEFAULTS.minFreeDiskMb,
      maxWorkspaceMb: e.DEVCONTROL_MAX_WORKSPACE_MB ?? RESOURCE_DEFAULTS.maxWorkspaceMb,
      maxEventsPerRun: e.DEVCONTROL_MAX_EVENTS_PER_RUN ?? RESOURCE_DEFAULTS.maxEventsPerRun,
      maxDbMb: e.DEVCONTROL_MAX_DB_MB ?? RESOURCE_DEFAULTS.maxDbMb,
      maxChildProcesses: e.DEVCONTROL_MAX_CHILD_PROCESSES ?? RESOURCE_DEFAULTS.maxChildProcesses,
      sampleMs: e.DEVCONTROL_RESOURCE_SAMPLE_MS ?? RESOURCE_DEFAULTS.sampleMs,
    },
    isolation: {
      profile: e.DEVCONTROL_ISOLATION ?? 'host',
      ...(e.DEVCONTROL_ISOLATION_IMAGE ? { image: e.DEVCONTROL_ISOLATION_IMAGE } : {}),
      network: e.DEVCONTROL_ISOLATION_NETWORK ?? 'bridge',
    },
  };
}

// ---------------------------------------------------------------------------
// Project configuration (projects/<id>/project.yaml)
// ---------------------------------------------------------------------------

export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const PermissionModeSchema = z.enum(['default', 'acceptEdits', 'bypassPermissions', 'plan', 'auto']);

export const ProjectFileSchema = z
  .object({
    id: z.string().regex(ID_PATTERN, 'must match ' + ID_PATTERN.source),
    name: z.string().min(1).optional(),
    /** Git repository Claude works on. Relative paths resolve against the project.yaml directory. */
    repoPath: z.string().min(1),
    /** Branch/commit the run worktree is created from. Defaults to the repo's current HEAD. */
    baseRef: z.string().min(1).optional(),
    /** Branches that must never change because of a run. */
    protectedBranches: z.array(z.string().min(1)).default(['main', 'master']),
    /** Repo-relative glob patterns Claude must not modify (e.g. ".env", "secrets/**"). */
    protectedPaths: z.array(z.string().min(1)).default([]),
    defaultTimeoutSeconds: z
      .number()
      .int()
      .positive()
      .max(7 * 24 * 3600)
      .optional(),
    claude: z
      .object({
        model: z.string().min(1).optional(),
        permissionMode: PermissionModeSchema.default('acceptEdits'),
        allowedTools: z.array(z.string().min(1)).default([]),
        disallowedTools: z.array(z.string().min(1)).default([]),
        maxTurns: z.number().int().positive().optional(),
        maxBudgetUsd: z.number().positive().finite().optional(),
        /** Extra environment variable NAMES to pass through to Claude (values are never logged). */
        passEnv: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).default([]),
      })
      .strict()
      .default({ permissionMode: 'acceptEdits', allowedTools: [], disallowedTools: [], passEnv: [] }),
    /** DC-V2-09: explicit opt-in; absent means legacy serial execution. */
    multiplexing: z.object({ maxReservedBudgetUsd: z.number().positive().finite() }).strict().optional(),
    /** Phase 3: consent to send review evidence of this project to an external model. Default OFF. */
    externalReview: z
      .object({ enabled: z.boolean().default(false) })
      .strict()
      .default({ enabled: false }),
    /** Phase 3: fixed, admin-approved verification commands (argv, no shell) run in the run worktree. */
    verification: z
      .object({
        commands: z
          .array(
            z
              .object({
                name: z.string().regex(/^[A-Za-z0-9._-]{1,40}$/),
                run: z.array(z.string().min(1)).min(1).max(30),
                timeoutSeconds: z.number().int().positive().max(3600).default(600),
              })
              .strict(),
          )
          .max(10)
          .default([]),
      })
      .strict()
      .default({ commands: [] }),
  })
  .strict();

export type ProjectFile = z.infer<typeof ProjectFileSchema>;

export type ProjectConfig = ProjectFile & {
  name: string;
  /** Absolute path of the git repository. */
  repoPath: string;
  configPath: string;
};

export function readProjectFile(configPath: string): ProjectConfig {
  let raw: unknown;
  try {
    raw = parseYaml(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    throw new ConfigError(`Cannot read project config ${configPath}: ${(err as Error).message}`);
  }
  const parsed = ProjectFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConfigError(`Invalid project config ${configPath}:\n${formatZodIssues(parsed.error)}`);
  }
  const dirName = path.basename(path.dirname(configPath));
  if (parsed.data.id !== dirName) {
    throw new ConfigError(
      `Invalid project config ${configPath}: id "${parsed.data.id}" must match its directory name "${dirName}"`,
    );
  }
  return {
    ...parsed.data,
    name: parsed.data.name ?? parsed.data.id,
    repoPath: path.resolve(path.dirname(configPath), parsed.data.repoPath),
    configPath,
  };
}

export type ProjectLoadResult = { projects: ProjectConfig[]; errors: { path: string; message: string }[] };

/** Loads every projects/<id>/project.yaml. Invalid files are reported, not thrown. */
export function loadProjectConfigs(projectsDir: string): ProjectLoadResult {
  const result: ProjectLoadResult = { projects: [], errors: [] };
  if (!fs.existsSync(projectsDir)) return result;
  for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(projectsDir, entry.name, 'project.yaml');
    if (!fs.existsSync(file)) continue;
    try {
      result.projects.push(readProjectFile(file));
    } catch (err) {
      result.errors.push({ path: file, message: (err as Error).message });
    }
  }
  result.projects.sort((a, b) => a.id.localeCompare(b.id));
  return result;
}
