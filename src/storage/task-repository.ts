import type { ProjectConfig } from '../config/schema.js';
import type { Project } from '../domain/project.js';
import { type Task, type TaskStatus, taskStateMachine } from '../domain/task.js';
import type { ParsedTaskSpec } from '../parser/markdown-task.js';
import { ConflictError, NotFoundError, ValidationError } from '../util/errors.js';
import { isoNow, type Clock, systemClock } from '../util/time.js';
import { immediate, type DB } from './database.js';

type ProjectRow = {
  id: string;
  name: string;
  repo_path: string;
  config_path: string;
  config_json: string;
  created_at: string;
  updated_at: string;
};

const toProject = (r: ProjectRow): Project => ({
  id: r.id,
  name: r.name,
  repoPath: r.repo_path,
  configPath: r.config_path,
  config: JSON.parse(r.config_json) as unknown,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export class ProjectRepository {
  constructor(
    private readonly db: DB,
    private readonly clock: Clock = systemClock,
  ) {}

  /** Inserts or refreshes a project from its project.yaml. */
  upsert(config: ProjectConfig): Project {
    const now = isoNow(this.clock);
    this.db
      .prepare(
        `INSERT INTO projects (id, name, repo_path, config_path, config_json, created_at, updated_at)
         VALUES (@id, @name, @repoPath, @configPath, @configJson, @now, @now)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, repo_path = excluded.repo_path,
           config_path = excluded.config_path, config_json = excluded.config_json, updated_at = excluded.updated_at`,
      )
      .run({
        id: config.id,
        name: config.name,
        repoPath: config.repoPath,
        configPath: config.configPath,
        configJson: JSON.stringify(config),
        now,
      });
    return this.get(config.id) as Project;
  }

  get(id: string): Project | undefined {
    const row = this.db.prepare<[string], ProjectRow>('SELECT * FROM projects WHERE id = ?').get(id);
    return row ? toProject(row) : undefined;
  }

  require(id: string): Project {
    const p = this.get(id);
    if (!p) throw new NotFoundError(`Project not found: ${id}`);
    return p;
  }

  list(): Project[] {
    return (this.db.prepare('SELECT * FROM projects ORDER BY id').all() as ProjectRow[]).map(toProject);
  }
}

type TaskRow = {
  project_id: string;
  id: string;
  title: string;
  objective: string;
  scope_json: string;
  out_of_scope_json: string;
  acceptance_json: string;
  verification_json: string;
  dependencies_json: string;
  limits_json: string;
  spec_path: string;
  spec_hash: string;
  spec_content: string;
  status: TaskStatus;
  created_at: string;
  updated_at: string;
};

const toTask = (r: TaskRow): Task => ({
  id: r.id,
  projectId: r.project_id,
  title: r.title,
  objective: r.objective,
  scope: JSON.parse(r.scope_json) as string[],
  outOfScope: JSON.parse(r.out_of_scope_json) as string[],
  acceptanceCriteria: JSON.parse(r.acceptance_json) as string[],
  verification: JSON.parse(r.verification_json) as string[],
  dependencies: JSON.parse(r.dependencies_json) as string[],
  limits: JSON.parse(r.limits_json) as Task['limits'],
  specPath: r.spec_path,
  specHash: r.spec_hash,
  specContent: r.spec_content,
  status: r.status,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export type ImportOutcome = { task: Task; action: 'created' | 'updated' | 'unchanged' };

export class TaskRepository {
  constructor(
    private readonly db: DB,
    private readonly clock: Clock = systemClock,
  ) {}

  /**
   * Imports a parsed spec. Re-importing the same file updates it (the new content becomes
   * the approved spec for future runs); the same id from a different file is a conflict.
   */
  importSpec(spec: ParsedTaskSpec): ImportOutcome {
    return immediate(this.db, () => {
      if (!this.db.prepare('SELECT 1 FROM projects WHERE id = ?').get(spec.projectId)) {
        throw new NotFoundError(
          `Project not found: ${spec.projectId} (create projects/${spec.projectId}/project.yaml first)`,
        );
      }
      const existing = this.get(spec.projectId, spec.id);
      const now = isoNow(this.clock);
      const values = {
        projectId: spec.projectId,
        id: spec.id,
        title: spec.title,
        objective: spec.objective,
        scope: JSON.stringify(spec.scope),
        outOfScope: JSON.stringify(spec.outOfScope),
        acceptance: JSON.stringify(spec.acceptanceCriteria),
        verification: JSON.stringify(spec.verification),
        dependencies: JSON.stringify(spec.dependencies),
        limits: JSON.stringify(spec.limits),
        specPath: spec.specPath,
        specHash: spec.specHash,
        specContent: spec.specContent,
        now,
      };
      let action: ImportOutcome['action'];
      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO tasks (project_id, id, title, objective, scope_json, out_of_scope_json, acceptance_json,
               verification_json, dependencies_json, limits_json, spec_path, spec_hash, spec_content, status,
               created_at, updated_at)
             VALUES (@projectId, @id, @title, @objective, @scope, @outOfScope, @acceptance, @verification,
               @dependencies, @limits, @specPath, @specHash, @specContent, 'PENDING', @now, @now)`,
          )
          .run(values);
        action = 'created';
      } else {
        if (existing.specPath !== spec.specPath) {
          throw new ConflictError(
            `Duplicate task id ${spec.projectId}/${spec.id}: already imported from ${existing.specPath}`,
            { id: spec.id, existing: existing.specPath, incoming: spec.specPath },
          );
        }
        if (existing.specHash === spec.specHash) {
          action = 'unchanged';
        } else {
          this.db
            .prepare(
              `UPDATE tasks SET title=@title, objective=@objective, scope_json=@scope, out_of_scope_json=@outOfScope,
                 acceptance_json=@acceptance, verification_json=@verification, dependencies_json=@dependencies,
                 limits_json=@limits, spec_hash=@specHash, spec_content=@specContent, updated_at=@now
               WHERE project_id=@projectId AND id=@id`,
            )
            .run(values);
          action = 'updated';
        }
      }
      this.recomputeReadiness(spec.projectId);
      return { task: this.get(spec.projectId, spec.id) as Task, action };
    });
  }

  get(projectId: string, id: string): Task | undefined {
    const row = this.db
      .prepare<[string, string], TaskRow>('SELECT * FROM tasks WHERE project_id = ? AND id = ?')
      .get(projectId, id);
    return row ? toTask(row) : undefined;
  }

  /** Resolves "M0-01", "inkgraph/M0-01" or ("M0-01", projectId). Ambiguous ids require a project. */
  resolve(ref: string, projectId?: string): Task {
    let pid = projectId;
    let id = ref;
    const slash = ref.indexOf('/');
    if (slash > 0) {
      pid = ref.slice(0, slash);
      id = ref.slice(slash + 1);
    }
    if (pid) {
      const t = this.get(pid, id);
      if (!t) throw new NotFoundError(`Task not found: ${pid}/${id}`);
      return t;
    }
    const rows = this.db.prepare<[string], TaskRow>('SELECT * FROM tasks WHERE id = ?').all(id);
    if (rows.length === 0) throw new NotFoundError(`Task not found: ${id}`);
    if (rows.length > 1) {
      throw new ValidationError(
        `Task id ${id} exists in several projects (${rows.map((r) => r.project_id).join(', ')}); use <project>/${id}`,
      );
    }
    return toTask(rows[0] as TaskRow);
  }

  list(filter: { projectId?: string; status?: TaskStatus } = {}): Task[] {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.projectId) {
      where.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.status) {
      where.push('status = ?');
      params.push(filter.status);
    }
    const sql = `SELECT * FROM tasks ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY project_id, id`;
    return (this.db.prepare(sql).all(...params) as TaskRow[]).map(toTask);
  }

  /** Validated status change. Same-status updates are no-ops. */
  setStatus(projectId: string, id: string, to: TaskStatus): Task {
    return immediate(this.db, () => {
      const task = this.get(projectId, id);
      if (!task) throw new NotFoundError(`Task not found: ${projectId}/${id}`);
      if (task.status === to) return task;
      taskStateMachine.assertTransition(task.status, to);
      this.db
        .prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE project_id = ? AND id = ?')
        .run(to, isoNow(this.clock), projectId, id);
      if (to === 'COMPLETED' || task.status === 'COMPLETED') this.recomputeReadiness(projectId);
      return this.get(projectId, id) as Task;
    });
  }

  /** Unmet dependency ids (missing or not COMPLETED). */
  unmetDependencies(task: Task): string[] {
    return task.dependencies.filter((dep) => this.get(task.projectId, dep)?.status !== 'COMPLETED');
  }

  /** PENDING <-> READY according to dependency completion. Other statuses are untouched. */
  recomputeReadiness(projectId: string): void {
    const now = isoNow(this.clock);
    const update = this.db.prepare(
      'UPDATE tasks SET status = ?, updated_at = ? WHERE project_id = ? AND id = ?',
    );
    for (const task of this.list({ projectId })) {
      if (task.status !== 'PENDING' && task.status !== 'READY') continue;
      const ready = this.unmetDependencies(task).length === 0;
      const target: TaskStatus = ready ? 'READY' : 'PENDING';
      if (target !== task.status) update.run(target, now, projectId, task.id);
    }
  }
}
