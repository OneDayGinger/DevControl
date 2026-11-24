import type { ProjectPlan } from '../api/project-plan.js';
import { ConflictError, NotFoundError } from '../util/errors.js';
import { isoNow, type Clock } from '../util/time.js';
import type { DB } from './database.js';

type Row = { payload: string; approved_at: string | null; approved_by: string | null };
const decode = (r: Row): ProjectPlan => ({ ...JSON.parse(r.payload) as ProjectPlan, status: r.approved_at ? 'APPROVED' : 'DRAFT', approvedAt: r.approved_at, approvedBy: r.approved_by });
export class ProjectPlanRepository {
  constructor(private readonly db: DB, private readonly clock: Clock) {}
  create(plan: ProjectPlan): void {
    this.db.prepare('INSERT INTO project_plans (id, project_id, payload, created_at) VALUES (?, ?, ?, ?)').run(plan.id,plan.projectId,JSON.stringify(plan),plan.createdAt);
  }
  get(projectId: string, id: string): ProjectPlan {
    const row = this.db.prepare('SELECT * FROM project_plans WHERE project_id=? AND id=?').get(projectId,id) as Row | undefined;
    if (!row) throw new NotFoundError('Project plan not found');
    return decode(row);
  }
  list(projectId: string): ProjectPlan[] {
    return (this.db.prepare('SELECT * FROM project_plans WHERE project_id=? ORDER BY created_at DESC, rowid DESC LIMIT 20').all(projectId) as Row[]).map(decode);
  }
  approve(projectId: string, id: string, hash: string, actor: string): ProjectPlan {
    const p = this.get(projectId,id);
    if (p.hash !== hash) throw new ConflictError('Plan hash changed; review again');
    if (p.status === 'DRAFT') this.db.prepare('UPDATE project_plans SET approved_at=?, approved_by=? WHERE project_id=? AND id=? AND approved_at IS NULL').run(isoNow(this.clock),actor,projectId,id);
    return this.get(projectId,id);
  }
}
