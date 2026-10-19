'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { PlanDTO, ProjectDTO, TaskDTO } from '@core/api/contracts';
import { MODE_LABEL, PLAN_LABEL } from '@/components/automation/labels';
import { useCsrf } from '@/components/session';
import { Badge, Empty, Status } from '@/components/ui';
import { type ApiError, apiPost, useApi } from '@/lib/client/api';

type PlansDTO = { plans: PlanDTO[]; enabled: boolean };
type ProjectsDTO = { projects: ProjectDTO[] };
type TasksDTO = { tasks: TaskDTO[] };

function CreatePlan({ onCreated }: { onCreated: (id: string) => void }) {
  const csrf = useCsrf();
  const projects = useApi<ProjectsDTO>('projects');
  const [project, setProject] = useState('');
  const tasks = useApi<TasksDTO>(project ? `tasks?project=${encodeURIComponent(project)}` : null);
  const [selected, setSelected] = useState<string[]>([]);
  const [mode, setMode] = useState<PlanDTO['mode']>('GUIDED');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const toggle = (id: string) =>
    setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));

  return (
    <section className="card" data-testid="create-plan">
      <h2>새 계획 (초안)</h2>
      <p className="muted">
        초안은 아무것도 실행하지 않습니다. 선택한 순서대로 작업이 진행되며, GPT 리뷰·작업 승인·후보 승격은
        모두 사람이 합니다. main 브랜치는 절대 변경되지 않습니다.
      </p>
      <div className="row">
        <label>
          프로젝트{' '}
          <select
            value={project}
            onChange={(e) => {
              setProject(e.target.value);
              setSelected([]);
            }}
            data-testid="plan-project"
          >
            <option value="">선택…</option>
            {projects.data?.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.id}
              </option>
            ))}
          </select>
        </label>
        <label>
          모드{' '}
          <select
            value={mode}
            onChange={(e) => setMode(e.target.value as PlanDTO['mode'])}
            data-testid="plan-mode"
          >
            {(['OFF', 'GUIDED', 'DELEGATED'] as const).map((m) => (
              <option key={m} value={m}>
                {MODE_LABEL[m]}
              </option>
            ))}
          </select>
        </label>
      </div>
      {project ? (
        <div>
          <p className="muted">클릭한 순서가 실행 순서입니다.</p>
          <ul className="plain">
            {tasks.data?.tasks.map((t) => (
              <li key={t.id}>
                <label>
                  <input
                    type="checkbox"
                    checked={selected.includes(t.id)}
                    onChange={() => toggle(t.id)}
                    data-testid={`plan-task-${t.id}`}
                  />{' '}
                  {selected.includes(t.id) ? `#${selected.indexOf(t.id) + 1} ` : ''}
                  {t.id} — {t.title} <span className="muted">({t.status})</span>
                </label>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {error ? (
        <div className="notice notice-bad" role="alert" data-testid="create-error">
          {error}
        </div>
      ) : null}
      <button
        className="btn btn-primary"
        disabled={!project || !selected.length || busy}
        data-testid="plan-create"
        onClick={async () => {
          setBusy(true);
          setError(undefined);
          try {
            const res = await apiPost<{ plan: PlanDTO }>(
              'automation/plans',
              { projectId: project, taskIds: selected, mode },
              csrf,
            );
            onCreated(res.plan.id);
          } catch (err) {
            setError((err as ApiError).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        초안 만들기
      </button>
    </section>
  );
}

export default function AutomationPage() {
  const router = useRouter();
  const { data, error, loading } = useApi<PlansDTO>('automation/plans', 4000);
  return (
    <>
      <p className="crumbs">
        <Link href="/">Overview</Link> / Automation
      </p>
      <h1>Supervised Automation</h1>
      {data && !data.enabled ? (
        <div className="notice notice-warn" data-testid="automation-disabled">
          이 데몬은 자동화가 꺼져 있습니다 (DEVCONTROL_AUTOMATION=on 필요). 초안은 만들 수 있지만 활성화할 수
          없습니다.
        </div>
      ) : null}
      <Status loading={loading && !data} error={error} stale={Boolean(data)} />
      {data ? (
        data.plans.length ? (
          <table className="table" data-testid="plan-list">
            <thead>
              <tr>
                <th>계획</th>
                <th>프로젝트</th>
                <th>모드</th>
                <th>상태</th>
                <th>작업</th>
                <th>갱신</th>
              </tr>
            </thead>
            <tbody>
              {data.plans.map((p) => (
                <tr key={p.id}>
                  <td>
                    <Link href={`/automation/${encodeURIComponent(p.id)}`}>{p.id.slice(0, 13)}</Link>
                  </td>
                  <td>{p.projectId}</td>
                  <td>{p.mode}</td>
                  <td>
                    <Badge tone={PLAN_LABEL[p.status].tone} title={PLAN_LABEL[p.status].hint}>
                      <span data-plan-status={p.status}>{PLAN_LABEL[p.status].text}</span>
                    </Badge>
                  </td>
                  <td>{p.tasks.map((t) => t.taskId).join(' → ')}</td>
                  <td className="muted">{p.updatedAt}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <Empty>아직 계획이 없습니다.</Empty>
        )
      ) : null}
      <CreatePlan onCreated={(id) => router.push(`/automation/${encodeURIComponent(id)}`)} />
    </>
  );
}
