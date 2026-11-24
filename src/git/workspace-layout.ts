import fs from 'node:fs';
import path from 'node:path';
import { ConfigError } from '../util/errors.js';

/** Keep managed checkouts outside DevControl's package and dependency tree. */
export function workspaceRoot(home: string): string {
  const absolute = path.resolve(home);
  if (path.dirname(absolute) === absolute) throw new ConfigError('DevControl home must not be a filesystem root');
  return path.join(path.dirname(absolute), `${path.basename(absolute)}-workspaces`);
}

/** A parent package scope or node_modules can change verification results even with a clean
 * Git tree. Refuse such a layout before creating a checkout. This is not an OS sandbox. */
export function assertCleanWorkspaceParents(target: string): void {
  let dir = path.dirname(path.resolve(target));
  for (;;) {
    if (fs.existsSync(dir)) {
      const real = fs.realpathSync.native(dir);
      const normalize = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p;
      if (normalize(real) !== normalize(dir)) throw new ConfigError(`Workspace parent resolves through a link: ${dir}`);
    }
    if (fs.existsSync(path.join(dir, 'package.json')) || fs.existsSync(path.join(dir, 'node_modules'))) {
      throw new ConfigError(`Workspace parent has an inherited Node package or dependency scope: ${dir}. Use a neutral parent for DevControl home.`);
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}
