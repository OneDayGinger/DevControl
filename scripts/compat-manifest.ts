/** Regenerates docs/compatibility-manifest.json (run: npm run compat:manifest). */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Context, createProgram } from '../src/cli/program.js';
import { API_VERSION } from '../src/daemon/server.js';
import { buildCompatManifest } from '../src/reliability/compat.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const program = createProgram(
  new Context({ stdout: () => {}, stderr: () => {}, env: process.env, cwd: root }),
);
const manifest = buildCompatManifest(root, API_VERSION, program);
fs.writeFileSync(
  path.join(root, 'docs', 'compatibility-manifest.json'),
  JSON.stringify(manifest, null, 2) + '\n',
);
process.stdout.write(
  `docs/compatibility-manifest.json: ${manifest.daemonRoutes.length} daemon routes, ${manifest.bffRoutes.length} BFF routes, ${manifest.cliCommands.length} CLI commands, ${manifest.migrations.length} migrations\n`,
);
