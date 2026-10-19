import fs from 'node:fs';
import path from 'node:path';

/**
 * Persistent "Disable GPT" switch for one DevControl home. Engaging it never needs a model
 * call and survives restarts. Only a human at the CLI can release it
 * (`devcontrol supervisor enable --confirm`); the dashboard can only engage it.
 */
export type KillState = { disabled: boolean; at?: string; by?: string; reason?: string };

export const killSwitchPath = (dataDir: string) => path.join(dataDir, 'gpt-kill-switch.json');

export function readKillSwitch(dataDir: string): KillState {
  try {
    const s = JSON.parse(fs.readFileSync(killSwitchPath(dataDir), 'utf8')) as KillState;
    return { ...s, disabled: s.disabled !== false };
  } catch (err) {
    // A file that exists but cannot be read is treated as "disabled" (fail closed).
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
      ? { disabled: false }
      : { disabled: true, reason: 'unreadable' };
  }
}

export function engageKillSwitch(dataDir: string, by: string, reason?: string): KillState {
  const state: KillState = {
    disabled: true,
    at: new Date().toISOString(),
    by,
    ...(reason ? { reason } : {}),
  };
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(killSwitchPath(dataDir), JSON.stringify(state, null, 2));
  return state;
}

export function releaseKillSwitch(dataDir: string): void {
  fs.rmSync(killSwitchPath(dataDir), { force: true });
}
