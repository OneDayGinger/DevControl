'use client';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import type { ProjectDTO, RunDTO, SupervisorStatusDTO, TaskDTO, TaskDetailDTO } from '@core/api/contracts';
import { AskPanel } from '@/components/supervisor/AskPanel';
import { ProjectChatPanel } from '@/components/chat/ProjectChatPanel';
import { useCsrf } from '@/components/session';
import { SupervisorStatusCard } from '@/components/supervisor/SupervisorPanel';
import { ProposalsPanel } from '@/components/chat/ProposalsPanel';
import { ConfirmButton, Empty, RunBadge, Status, TaskBadge } from '@/components/ui';
import { apiPost, useApi } from '@/lib/client/api';
import { formatTime } from '@/lib/labels';

type ProjectsDTO = { projects: ProjectDTO[] };
type TasksDTO = { tasks: TaskDTO[] };

/**
 * Discoverable GPT chat: pick a project (Task optional) and get a real, persisted project-scoped
 * conversation (`ProjectChatPanel`), plus the project's real status (Claude Run, independent
 * verification, approval) read straight from the daemon. Selecting a Task additionally shows its
 * Run management and the existing Task-scoped ASK/PROPOSE thread (`AskPanel`) as a separate
 * section. Loading this page — including switching project/task and the periodic status refresh
 * — never calls OpenAI/Claude by itself; every model call requires its own explicit preview +
 * confirm click and is subject to the same budget/kill-switch checks as the rest of the
 * Supervisor UI.
 */
function ChatView() {
  const router = useRouter();
  const csrf = useCsrf();
  const params = useSearchParams();
  const projectId = params.get('project') ?? '';
  const taskId = params.get('task') ?? '';

  const projects = useApi<ProjectsDTO>('projects');
  const tasks = useApi<TasksDTO>(projectId ? `tasks?project=${encodeURIComponent(projectId)}` : null);
  const taskDetail = useApi<TaskDetailDTO>(
    projectId && taskId ? `tasks/${encodeURIComponent(taskId)}?project=${encodeURIComponent(projectId)}` : null,
    4000,
  );
  const status = useApi<SupervisorStatusDTO>(
    projectId ? `supervisor/status?project=${encodeURIComponent(projectId)}${taskId ? `&task=${encodeURIComponent(taskId)}` : ''}` : null,
    4000,
  );

  const setParams = (next: { project?: string; task?: string }) => {
    const p = next.project ?? projectId;
    const t = next.task ?? '';
    const qs = p ? `?project=${encodeURIComponent(p)}${t ? `&task=${encodeURIComponent(t)}` : ''}` : '';
    router.push(`/chat${qs}`);
  };

  const task = taskDetail.data?.task;
  const latestRun: RunDTO | undefined = taskDetail.data?.runs[0];

  return (
    <>
      <div className="row between">
        <h1>Chat</h1>
      </div>
      <p className="muted small">
        GPT 답변은 권고일 뿐입니다. 아래 제안 카드는 GPT가 만든 것이 아니라 DevControl이 현재 Run/검증
        기록에서 직접 계산한 것이며, Confirm은 CLI와 동일한 서버 쪽 검증을 거칩니다. 어떤 경우에도 자동으로
        Git 병합·작업 승인·예산 초기화·재시도를 하지 않습니다.
      </p>

      <div className="row">
        <label className="row">
          프로젝트
          <select
            value={projectId}
            onChange={(e) => setParams({ project: e.target.value })}
            data-testid="chat-project-select"
          >
            <option value="">선택</option>
            {projects.data?.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.id})
              </option>
            ))}
          </select>
        </label>
        <label className="row">
          작업
          <select
            value={taskId}
            disabled={!projectId}
            onChange={(e) => setParams({ task: e.target.value })}
            data-testid="chat-task-select"
          >
            <option value="">선택</option>
            {tasks.data?.tasks.map((t) => (
              <option key={t.id} value={t.id}>
                {t.id} · {t.title}
              </option>
            ))}
          </select>
        </label>
      </div>
      <Status error={projects.error ?? tasks.error} />

      {!projectId ? (
        <Empty>채팅을 시작하려면 먼저 프로젝트를 선택하세요.</Empty>
      ) : (
        <>
          {status.data ? (
            <SupervisorStatusCard status={status.data} />
          ) : (
            <Status loading={status.loading} error={status.error} />
          )}

          <ProjectChatPanel key={projectId} projectId={projectId} />

          {!taskId ? (
            <Empty>작업을 선택하면 해당 작업의 Run 상태·독립 검증·질문/변경 초안 기록도 볼 수 있습니다.</Empty>
          ) : (
            <>
              <Status error={taskDetail.error} />
              {task ? (
                <section className="card" data-testid="chat-task-status">
                  <h2>
                    읽기 전용 상태 — {task.id} · {task.title} <TaskBadge status={task.status} />
                  </h2>
                  {task.status === 'READY' ? (
                    <div className="row" data-testid="chat-start-run">
                      <ConfirmButton
                        label="Claude Run 시작 검토"
                        title="새 Claude Run 시작 — 확인"
                        testId="confirm-start-run"
                        body={
                          <p>
                            {projectId}/{task.id} 작업의 새 Claude Code 실행을 시작합니다. 모델 사용량이 발생할 수
                            있으며, 최종 작업 승인이나 Git 병합은 자동으로 이루어지지 않습니다.
                          </p>
                        }
                        confirmLabel="실행"
                        onConfirm={async () => {
                          const res = await apiPost<{ run: RunDTO }>(
                            'runs',
                            { task: task.id, project: projectId },
                            csrf,
                          );
                          await taskDetail.reload();
                          router.push(`/runs/${res.run.id}`);
                        }}
                      />
                    </div>
                  ) : null}
                  {latestRun ? (
                    <p className="small">
                      최신 Run{' '}
                      <Link href={`/runs/${latestRun.id}`} className="mono">
                        {latestRun.id.slice(0, 8)}
                      </Link>{' '}
                      <RunBadge status={latestRun.status} /> · {formatTime(latestRun.startedAt ?? latestRun.createdAt)}
                      {latestRun.errorCode ? ` · ${latestRun.errorCode}` : ''}
                    </p>
                  ) : (
                    <p className="muted small">아직 이 작업의 Run이 없습니다.</p>
                  )}
                </section>
              ) : null}

              {latestRun ? (
                <>
                  <h2>제안 (Run 재개 / 독립 검증)</h2>
                  <ProposalsPanel key={latestRun.id} run={latestRun} onChanged={taskDetail.reload} />
                </>
              ) : null}

              <AskPanel projectId={projectId} taskId={taskId} runId={latestRun?.id} />
            </>
          )}
        </>
      )}
    </>
  );
}

export default function Page() {
  return (
    <Suspense>
      <ChatView />
    </Suspense>
  );
}
