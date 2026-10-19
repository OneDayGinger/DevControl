/**
 * Fault-injection hooks (P5-11). Production code only *calls* `hit()`; the hook itself is
 * injected programmatically by test harnesses (tests/fixtures/fault-injection). There is no
 * environment variable, config key or API that enables a failpoint in a normal build.
 */
export const FAILPOINTS = [
  'run.before-spawn',
  'run.after-spawn',
  'run.after-file-change',
  'event.append',
  'snapshot.before-ref',
  'snapshot.after-ref',
  'review.after-reservation',
  'promote.before-ref',
  'promote.after-ref',
  'backup.mid',
  'restore.mid',
] as const;
export type FailpointName = (typeof FAILPOINTS)[number];

export type Failpoints = (name: FailpointName, context?: Record<string, unknown>) => void | Promise<void>;

export async function hit(
  fp: Failpoints | undefined,
  name: FailpointName,
  context?: Record<string, unknown>,
): Promise<void> {
  if (fp) await fp(name, context);
}

/** Synchronous variant for code paths that cannot await (throws to simulate an I/O error). */
export function hitSync(
  fp: Failpoints | undefined,
  name: FailpointName,
  context?: Record<string, unknown>,
): void {
  if (fp) void fp(name, context);
}
