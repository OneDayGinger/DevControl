import fs from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import { CEILINGS, GLOBAL_LIFETIME_USD, MODE_MODEL } from '../supervisor/policy.js';
import { MIGRATIONS } from '../storage/database.js';

/**
 * Machine-readable compatibility manifest (P5-01): API routes, BFF allow-list, CLI commands,
 * migrations and the fixed GPT cost policy. `tests/unit/compat.test.ts` regenerates it and fails
 * on any drift from docs/compatibility-manifest.json, so contract changes are always deliberate.
 */
export type CompatManifest = {
  apiVersion: number;
  daemonRoutes: string[];
  bffRoutes: string[];
  cliCommands: string[];
  migrations: { version: number; tables: string[] }[];
  gptPolicy: {
    models: Record<string, string>;
    ceilings: unknown;
    globalLifetimeUsd: number;
    retries: 0;
    concurrency: number;
  };
};

export function daemonRoutes(serverSource: string): string[] {
  return [...serverSource.matchAll(/route\(\s*'(GET|POST|PUT|DELETE)',\s*'([^']+)'/g)]
    .map((m) => `${m[1]} /api${m[2]}`)
    .sort();
}

export function bffRoutes(routesSource: string): string[] {
  const out = [...routesSource.matchAll(/method:\s*'(GET|POST)',\s*pattern:\s*'([^']+)'/g)].map(
    (m) => `${m[1]} ${m[2]}`,
  );
  // Generated command routes (Phase 4 plan controls).
  const cmds = /\(\[([^\]]+)\] as const\)\.map\(/.exec(routesSource)?.[1];
  if (cmds)
    for (const c of cmds.split(',').map((x) => x.trim().replace(/'/g, '')))
      out.push(`POST automation/plans/:id/${c}`);
  return out.sort();
}

export function cliCommands(program: Command): string[] {
  const out: string[] = [];
  const walk = (c: Command, prefix: string) => {
    for (const sub of c.commands) {
      const name = `${prefix}${sub.name()}`;
      if (!sub.commands.length) out.push(name);
      walk(sub, `${name} `);
    }
  };
  walk(program, '');
  return out.sort();
}

export function migrationTables(): CompatManifest['migrations'] {
  return MIGRATIONS.map((sql, i) => ({
    version: i + 1,
    tables: [...sql.matchAll(/CREATE TABLE (\w+)/g)].map((m) => m[1] as string).sort(),
  }));
}

export function buildCompatManifest(root: string, apiVersion: number, program: Command): CompatManifest {
  return {
    apiVersion,
    daemonRoutes: daemonRoutes(fs.readFileSync(path.join(root, 'src/daemon/server.ts'), 'utf8')),
    bffRoutes: bffRoutes(fs.readFileSync(path.join(root, 'apps/dashboard/lib/routes.ts'), 'utf8')),
    cliCommands: cliCommands(program),
    migrations: migrationTables(),
    gptPolicy: {
      models: { ...MODE_MODEL },
      ceilings: CEILINGS,
      globalLifetimeUsd: GLOBAL_LIFETIME_USD,
      retries: 0,
      concurrency: CEILINGS.operational.concurrency as number,
    },
  };
}
