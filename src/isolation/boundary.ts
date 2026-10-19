import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IsolationConfig } from '../config/schema.js';
import { BASE_ENV_ALLOWLIST } from '../runner/claude-adapter.js';
import { exportBase, type ImportResult, importChanges, type StagingManifest } from './staging.js';

/**
 * Execution boundary (P5-03). HOST_RESTRICTED is today's behaviour — restricted environment
 * and Claude permission rules on the host — and is **not a security sandbox**. ISOLATED runs
 * the worker on a minimised export with only that directory writable; it is used only after
 * the adapter's probe verified the boundary. There is never an automatic downgrade.
 */
export type IsolationProfile = 'HOST_RESTRICTED' | 'ISOLATED';

export type IsolationStatus = {
  profile: IsolationProfile;
  adapter: string;
  /** The adapter can run work at all. */
  available: boolean;
  /** The boundary was verified on this host (self-test passed). Never true for HOST_RESTRICTED. */
  verified: boolean;
  guarantees: string[];
  notGuaranteed: string[];
  network: string;
  reason?: string;
};

export type BoundaryContext = {
  runId: string;
  workspace: string;
  repoPath: string;
  baseCommit: string;
  protectedPaths: string[];
  sandboxRoot: string;
  maxImportBytes: number;
  maxChildProcesses: number;
};

export type PreparedBoundary = {
  cwd: string;
  transformEnv?: (env: Record<string, string>) => Record<string, string>;
  /** Replaces the host launch of Claude with an isolated one (gets Claude's own arguments). */
  launch?: (claudeArgs: string[]) => { command: string; args: string[] };
  /** After the worker exited: imports validated changes into the run worktree. */
  finish(): Promise<ImportResult | undefined>;
  cleanup(): Promise<void>;
  /** Recorded as the run's isolation attestation. */
  policy: Record<string, unknown>;
  excluded: StagingManifest['excluded'];
};

export interface ExecutionBoundary {
  readonly profile: IsolationProfile;
  readonly adapter: string;
  status(): Promise<IsolationStatus>;
  prepare(ctx: BoundaryContext): Promise<PreparedBoundary>;
}

export const HOST_WARNING =
  'HOST_RESTRICTED is not an OS-level sandbox: Claude and the commands it runs execute as your user on this machine. Only restricted environment variables and Claude permission rules apply.';

export class HostRestrictedBoundary implements ExecutionBoundary {
  readonly profile = 'HOST_RESTRICTED' as const;
  readonly adapter = 'host';
  async status(): Promise<IsolationStatus> {
    return {
      profile: this.profile,
      adapter: this.adapter,
      available: true,
      verified: false,
      guarantees: ['environment allow-list (no OpenAI/DevControl GPT variables, no daemon token)', 'Claude permission deny rules for protected paths', 'post-run protected path/branch checks'],
      notGuaranteed: ['file system confinement', 'network egress control', 'reading of files outside the worktree'],
      network: 'host network (unrestricted)',
      reason: HOST_WARNING,
    };
  } // prettier-ignore
  async prepare(ctx: BoundaryContext): Promise<PreparedBoundary> {
    return {
      cwd: ctx.workspace,
      finish: async () => undefined,
      cleanup: async () => undefined,
      policy: { warning: HOST_WARNING },
      excluded: [],
    };
  }
}

/** Shared staging logic: export → (worker) → validated import. Subclasses decide how to launch. */
export abstract class StagingBoundary implements ExecutionBoundary {
  readonly profile = 'ISOLATED' as const;
  abstract readonly adapter: string;
  abstract status(): Promise<IsolationStatus>;
  protected abstract launcher(
    ctx: BoundaryContext,
    dirs: { workspace: string; home: string; tmp: string },
  ): Pick<PreparedBoundary, 'transformEnv' | 'launch'> & { policy: Record<string, unknown> };

  async prepare(ctx: BoundaryContext): Promise<PreparedBoundary> {
    const st = await this.status();
    if (!st.available || !st.verified) throw new Error(`ISOLATION_UNAVAILABLE: ${st.reason ?? 'isolated profile not verified'}`);
    const root = path.join(ctx.sandboxRoot, ctx.runId);
    const dirs = { workspace: path.join(root, 'workspace'), home: path.join(root, 'home'), tmp: path.join(root, 'tmp') };
    fs.mkdirSync(dirs.home, { recursive: true });
    fs.mkdirSync(dirs.tmp, { recursive: true });
    const manifest = await exportBase(ctx.repoPath, ctx.baseCommit, dirs.workspace, ctx.protectedPaths);
    const l = this.launcher(ctx, dirs);
    return {
      cwd: dirs.workspace,
      ...l,
      excluded: manifest.excluded,
      policy: { ...l.policy, guarantees: st.guarantees, notGuaranteed: st.notGuaranteed, network: st.network, excludedFromInput: manifest.excluded.length },
      finish: async () => importChanges(dirs.workspace, manifest, ctx.workspace, ctx.protectedPaths, ctx.maxImportBytes),
      cleanup: async () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }),
    };
  } // prettier-ignore
}

/** Minimal environment for an isolated worker: OS basics only, home/temp inside the sandbox. */
export function isolatedEnv(env: Record<string, string>, dirs: { home: string; tmp: string }, keep: string[] = []): Record<string, string> {
  const osOnly = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'SystemDrive', 'windir', 'COMSPEC', 'ComSpec', 'LANG', 'LC_ALL', 'TZ', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS'];
  const out: Record<string, string> = {};
  for (const k of [...osOnly, ...keep]) if (env[k] !== undefined && (BASE_ENV_ALLOWLIST.includes(k) || keep.includes(k))) out[k] = env[k] as string;
  for (const [k, v] of Object.entries(env)) if (k.startsWith('DEVCONTROL_RUN_') || k === 'DEVCONTROL_TASK_ID' || k === 'DEVCONTROL_PROJECT_ID') out[k] = v;
  Object.assign(out, { HOME: dirs.home, USERPROFILE: dirs.home, APPDATA: dirs.home, LOCALAPPDATA: dirs.home, XDG_CONFIG_HOME: dirs.home, TEMP: dirs.tmp, TMP: dirs.tmp, TMPDIR: dirs.tmp });
  return out;
} // prettier-ignore

function run(cmd: string, args: string[], timeoutMs = 60_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { windowsHide: true, timeout: timeoutMs }, (err, stdout, stderr) =>
        resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }),
      );
    } catch (err) {
      resolve({ code: 1, stdout: '', stderr: String(err) });
    }
  });
} // prettier-ignore

/**
 * ISOLATED via Docker (rootless recommended). Only the staging export is mounted (rw); the
 * root file system is read-only, capabilities are dropped and no host home, SSH keys, `.env`,
 * budget ledger, daemon token, Docker socket or Git common dir is passed. Network egress is
 * **not** claimed to be blocked unless `DEVCONTROL_ISOLATION_NETWORK=none` (then Claude cannot
 * reach its API either). Verified only by a self-test on this host.
 */
export class DockerBoundary extends StagingBoundary {
  readonly adapter = 'docker';
  private cached?: Promise<IsolationStatus>;
  constructor(
    private readonly cfg: IsolationConfig,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    super();
  }

  status(): Promise<IsolationStatus> {
    this.cached ??= this.probe();
    return this.cached;
  }

  private async probe(): Promise<IsolationStatus> {
    const base = {
      profile: 'ISOLATED' as const,
      adapter: this.adapter,
      guarantees: ['only the staging export is writable (read-only root, tmpfs /tmp)', 'no host home, SSH keys, .env, budget ledger, daemon token, Docker socket or Git metadata inside', 'all capabilities dropped, no-new-privileges, process count limit', 'host imports only validated changes'],
      notGuaranteed: this.cfg.network === 'none' ? ['Claude cannot authenticate without network; use only for offline workers'] : ['network egress (bridge network: arbitrary internet access is possible)'],
      network: this.cfg.network === 'none' ? 'none (enforced by docker --network none)' : 'bridge (not restricted)',
    };
    const fail = (reason: string): IsolationStatus => ({ ...base, available: false, verified: false, reason });
    if (!this.cfg.image) return fail('DEVCONTROL_ISOLATION_IMAGE is not set (an image with the Claude Code CLI is required)');
    const v = await run('docker', ['version', '--format', '{{.Server.Version}}'], 20_000);
    if (v.code !== 0) return fail(`docker is not available: ${(v.stderr || v.stdout).trim().slice(0, 200) || 'not installed'}`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcontrol-isolation-probe-'));
    try {
      const marker = 'escape-marker';
      const t = await run('docker', ['run', '--rm', '--network', 'none', '--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '-v', `${dir}:/workspace:rw`, '-w', '/workspace', this.cfg.image, 'sh', '-c', `touch /workspace/ok && ! touch /${marker} 2>/dev/null && ! ls /root/.ssh >/dev/null 2>&1 && echo isolated`], 120_000);
      const ok = t.code === 0 && t.stdout.includes('isolated') && fs.existsSync(path.join(dir, 'ok'));
      return ok ? { ...base, available: true, verified: true } : fail(`isolation self-test failed: ${(t.stderr || t.stdout).trim().slice(0, 300)}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } // prettier-ignore

  protected launcher(ctx: BoundaryContext, dirs: { workspace: string; home: string; tmp: string }) {
    const name = `devcontrol-${ctx.runId}`;
    const authEnv = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'].filter((k) => this.env[k]);
    return {
      transformEnv: (env: Record<string, string>) => {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(env)) if (/^(PATH|Path|PATHEXT|SystemRoot|SYSTEMROOT|windir|COMSPEC|ComSpec|TEMP|TMP|HOME|USERPROFILE|DOCKER_HOST|DOCKER_CONTEXT|DOCKER_CONFIG|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN)$/.test(k)) out[k] = v;
        return out;
      },
      launch: (claudeArgs: string[]) => ({
        command: 'docker',
        args: ['run', '--rm', '-i', '--init', '--name', name, '--network', this.cfg.network, '--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', String(ctx.maxChildProcesses), '-v', `${dirs.workspace}:/workspace:rw`, '-w', '/workspace', '-e', 'HOME=/tmp', ...authEnv.flatMap((k) => ['-e', k]), this.cfg.image as string, 'claude', ...claudeArgs],
      }),
      policy: { container: name, image: this.cfg.image, mounts: ['staging:/workspace:rw'], authEnv },
    };
  } // prettier-ignore
}

export function createBoundary(
  cfg: IsolationConfig,
  env: NodeJS.ProcessEnv = process.env,
): ExecutionBoundary {
  return cfg.profile === 'docker' ? new DockerBoundary(cfg, env) : new HostRestrictedBoundary();
}
