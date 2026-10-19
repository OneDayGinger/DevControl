import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** DevControl's own version (package.json), shared by CLI, daemon and backups. */
function readVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(path.join(here, '..', '..', 'package.json'), 'utf8')) as {
      version?: string;
    };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export const DEVCONTROL_VERSION = readVersion();
