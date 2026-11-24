import { describe, expect, it } from 'vitest';
import type { ProjectConfig } from '../../src/config/schema.js';
import { validateProjectPlan, safePath } from '../../src/supervisor/project-planner.js';
import type { ProjectPlanOutput } from '../../src/api/project-plan.js';

const project = { protectedPaths: ['apps/**', 'private/**'] } as ProjectConfig;
const inventory = ['src/a.ts','src/b.ts','src/c.ts'];
const task = (id: string, file: string, dependencies: string[] = []): ProjectPlanOutput['tasks'][number] => ({ id, title: id, objective: 'Implement a small change', dependencies, contextFiles: [file], allowedPaths: [file], acceptanceCriteria: ['Test passes'], outOfScope: ['Other files'], worker: { preferred: 'sonnet', complexity: 'low', maxTurns: 10, maxBudgetUsd: 1 } });
const validate = (tasks: ProjectPlanOutput['tasks']) => validateProjectPlan({ summary: 'Plan', tasks },project,inventory);

describe('project planner validation', () => {
  it('builds dependency layers deterministically', () => {
    expect(validate([task('A','src/a.ts'),task('B','src/b.ts'),task('C','src/c.ts',['A','B'])]).layers).toEqual([['A','B'],['C']]);
  });
  it('rejects duplicates, unknown dependencies and cycles', () => {
    expect(()=>validate([task('A','src/a.ts'),task('A','src/b.ts')])).toThrow();
    expect(()=>validate([task('A','src/a.ts',['Z'])])).toThrow();
    expect(()=>validate([task('A','src/a.ts',['B']),task('B','src/b.ts',['A'])])).toThrow();
  });
  it('requires dependencies for competing writers and readers', () => {
    expect(()=>validate([task('A','src/a.ts'),task('B','src/a.ts')])).toThrow(/conflict/);
    expect(()=>validate([task('A','src/a.ts'),{ ...task('B','src/b.ts'), contextFiles: ['src/a.ts'] }])).toThrow(/conflict/);
    expect(validate([task('A','src/a.ts'),task('B','src/a.ts',['A'])]).layers).toEqual([['A'],['B']]);
  });
  it('rejects protected, secret, traversal, Windows alias and glob paths', () => {
    for (const p of ['apps/a.ts','APPS/a.ts','private/a.ts','src/.env','src/../a.ts','C:/a.ts','src/*.ts','src/con.ts','src/a.ts.','src/a.ts:stream','src\\a.ts','src/.git/config']) expect(safePath(p,project),p).toBe(false);
    expect(()=>validate([{...task('A','src/a.ts'),allowedPaths:['apps/a.ts']}])).toThrow();
    expect(()=>validate([{...task('A','src/a.ts'),contextFiles:['unknown.ts']}])).toThrow();
    expect(()=>validate([{...task('A','src/a.ts'),worker:{...task('A','src/a.ts').worker,maxTurns:71}}])).toThrow();
  });
  it('allows a needs-input response without tasks', () => expect(validate([]).layers).toEqual([]));
});
