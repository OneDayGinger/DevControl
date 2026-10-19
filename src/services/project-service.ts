import fs from 'node:fs';
import path from 'node:path';
import { type AppConfig, loadProjectConfigs, type ProjectConfig, readProjectFile } from '../config/schema.js';
import type { Project } from '../domain/project.js';
import {
  expandTaskPaths,
  isPathInside,
  loadTaskFiles,
  type ParsedTaskSpec,
} from '../parser/markdown-task.js';
import type { Store } from '../storage/store.js';
import type { ImportOutcome } from '../storage/task-repository.js';
import { NotFoundError, ValidationError } from '../util/errors.js';

export type SyncResult = { projects: Project[]; errors: { path: string; message: string }[] };

/** projects/<id>/project.yaml is the source of truth; the DB keeps a copy for history and joins. */
export function syncProjects(store: Store, config: AppConfig): SyncResult {
  const loaded = loadProjectConfigs(config.projectsDir);
  store.transaction(() => {
    for (const p of loaded.projects) store.projects.upsert(p);
  });
  return { projects: store.projects.list(), errors: loaded.errors };
}

export function loadProjectConfig(config: AppConfig, projectId: string): ProjectConfig {
  const file = path.join(config.projectsDir, projectId, 'project.yaml');
  if (!isPathInside(config.projectsDir, file) || !fs.existsSync(file)) {
    throw new NotFoundError(`Project not found: ${projectId} (expected ${file})`);
  }
  return readProjectFile(file);
}

export type ImportResult = { outcomes: (ImportOutcome & { warnings: string[] })[] };

/** Parses all given files first (all-or-nothing validation), then imports them in one transaction. */
export function importTasks(store: Store, config: AppConfig, inputs: string[]): ImportResult {
  if (inputs.length === 0) throw new ValidationError('No task files given');
  syncProjects(store, config);
  const files = expandTaskPaths(inputs, config.home);
  if (files.length === 0) throw new ValidationError('No .md task specs found');
  const specs: ParsedTaskSpec[] = loadTaskFiles(files, { home: config.home, tasksDir: config.tasksDir });
  const outcomes = store.transaction(() =>
    specs.map((spec) => ({
      ...store.tasks.importSpec(spec),
      warnings: spec.unknownSections.map((h) => `unrecognized section "${h}" (kept in spec, not parsed)`),
    })),
  );
  return { outcomes };
}
