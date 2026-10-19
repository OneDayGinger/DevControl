import {
  type BoundaryContext,
  isolatedEnv,
  type IsolationStatus,
  StagingBoundary,
} from '../../src/isolation/boundary.js';

/**
 * TEST-ONLY execution boundary. It runs the Fake Claude on the host, but inside the real
 * staging pipeline (minimised export, isolated env/home/tmp, validated import). It exercises
 * everything DevControl controls itself; it does NOT provide OS-level confinement (absolute
 * paths are still reachable), so it is never constructed by the daemon or the CLI — only
 * injected into `Daemon.start({ isolation })` by tests.
 */
export class SimulatedIsolatedBoundary extends StagingBoundary {
  readonly adapter = 'simulated-for-tests';
  constructor(private readonly verified = true) {
    super();
  }
  async status(): Promise<IsolationStatus> {
    return {
      profile: 'ISOLATED',
      adapter: this.adapter,
      available: true,
      verified: this.verified,
      guarantees: [
        'minimised input (no .git, secrets or protected paths)',
        'isolated environment/home/tmp',
        'validated import',
      ],
      notGuaranteed: ['OS-level confinement (test double)'],
      network: 'host (test double)',
      ...(this.verified ? {} : { reason: 'simulated: not verified' }),
    };
  }
  protected launcher(_ctx: BoundaryContext, dirs: { workspace: string; home: string; tmp: string }) {
    return {
      transformEnv: (env: Record<string, string>) => isolatedEnv(env, dirs),
      policy: { simulated: true },
    };
  }
}
