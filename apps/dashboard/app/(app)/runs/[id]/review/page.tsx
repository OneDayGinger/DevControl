'use client';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import type {
  ChangesDTO,
  ChecksDTO,
  ReviewListDTO,
  RunDetailDTO,
  RunEventDTO,
  TaskDetailDTO,
} from '@core/api/contracts';
import { FileList } from '@/components/FileList';
import { NotesPanel } from '@/components/NotesPanel';
import { useCsrf } from '@/components/session';
import { ASSESSMENT_LABEL, CHECK_LABEL, CHECK_TONE } from '@/components/supervisor/labels';
import { RefLink } from '@/components/supervisor/RefLink';
import { SupervisorPanel } from '@/components/supervisor/SupervisorPanel';
import { Badge, ConfirmButton, LongText, RunBadge, Status, TaskBadge } from '@/components/ui';
import { apiPost, useApi } from '@/lib/client/api';
import { commandEvidence } from '@/lib/events';
import { ACTIVE_RUN } from '@/lib/labels';

const VERDICTS = ['UNKNOWN', 'PASS', 'FAIL'] as const;
type Verdict = (typeof VERDICTS)[number];
const VERDICT_LABEL: Record<Verdict, string> = { UNKNOWN: '미확인', PASS: '충족', FAIL: '미충족' };

const EVIDENCE_TYPES = ['TOOL_STARTED', 'TOOL_FINISHED', 'CLAUDE_RESULT', 'SYSTEM_WARNING', 'RUN_FAILED'];

type GptCriterion = { index: number; assessment: string; evidenceRefs: string[]; note: string };

export default function ReviewPage() {
  const { id } = useParams<{ id: string }>();
  const csrf = useCsrf();
  const detail = useApi<RunDetailDTO>(`runs/${encodeURIComponent(id)}`, 3000);
  const run = detail.data?.run;
  const task = useApi<TaskDetailDTO>(
    run ? `tasks/${encodeURIComponent(run.taskId)}?project=${encodeURIComponent(run.projectId)}` : null,
    5000,
  );
  const changes = useApi<ChangesDTO>(run ? `runs/${encodeURIComponent(run.id)}/changes` : null);
  const evidence = useApi<{ events: RunEventDTO[] }>(
    run
      ? `runs/${encodeURIComponent(run.id)}/events?limit=10000&${EVIDENCE_TYPES.map((t) => `type=${t}`).join('&')}`
      : null,
  );

  const checks = useApi<ChecksDTO>(run ? `runs/${encodeURIComponent(run.id)}/checks` : null, 5000);
  const supervisorReviews = useApi<ReviewListDTO>(
    run ? `runs/${encodeURIComponent(run.id)}/reviews` : null,
    3000,
  );

  if (!run || !task.data)
    return <Status loading={!detail.error && !task.error} error={detail.error ?? task.error} />;
  // Latest finished GPT review (COMPLETED or STALE) feeds the "GPT 판단" column.
  const latestReview = supervisorReviews.data?.reviews.find(
    (r) => r.result && ['COMPLETED', 'STALE'].includes(r.status),
  );
  const gptCriteria =
    (latestReview?.result?.output as { criteria?: GptCriterion[] } | undefined)?.criteria ?? [];
  const t = task.data.task;
  const actions = task.data.actions.filter((a) => !a.runId || a.runId === run.id);
  const latestMark = new Map<number, Verdict>();
  for (const a of actions)
    if (a.kind === 'CRITERION_MARK') latestMark.set(Number(a.payload.index), a.payload.verdict as Verdict);
  const commands = commandEvidence(evidence.data?.events ?? []);
  const result = evidence.data?.events.filter((e) => e.type === 'CLAUDE_RESULT').at(-1);
  const resultPayload = (result?.payload ?? {}) as {
    result?: string;
    isError?: boolean;
    numTurns?: number;
    totalCostUsd?: number;
  };
  const warnings = (evidence.data?.events ?? []).filter((e) => e.type === 'SYSTEM_WARNING');
  const violations = warnings.filter((w) => (w.payload as { code?: string }).code === 'PROTECTION_VIOLATION');
  const isLatestRun = task.data.runs[0]?.id === run.id;

  return (
    <>
      <p className="crumbs">
        <Link href="/">Overview</Link> /{' '}
        <Link href={`/tasks/${encodeURIComponent(t.id)}?project=${encodeURIComponent(t.projectId)}`}>
          {t.projectId}/{t.id}
        </Link>{' '}
        / <Link href={`/runs/${run.id}`}>Run {run.id.slice(0, 8)}</Link> / 검토
      </p>
      <div className="row between">
        <h1>결과 검토 · {t.title}</h1>
        <div className="row">
          <RunBadge status={run.status} /> <TaskBadge status={t.status} />
        </div>
      </div>
      <div className="notice notice-info">
        Run 상태(Claude 실행 결과), Task 상태(사람의 검토), main 병합은 서로 다릅니다. 이 화면의 승인은 Task를
        COMPLETED로 표시할 뿐이며 <b>코드를 병합하지 않습니다</b>.
      </div>
      {violations.length ? (
        <div className="notice notice-bad" data-testid="violations">
          보호 규칙 위반:{' '}
          {violations.map((v) => String((v.payload as { message?: string }).message)).join('; ')}
        </div>
      ) : null}
      {!isLatestRun ? (
        <div className="notice notice-warn">
          이 Run은 작업의 최신 Run이 아닙니다. 승인은 작업 단위로 적용됩니다.
        </div>
      ) : null}
      {ACTIVE_RUN.has(run.status) ? (
        <div className="notice notice-warn">Run이 아직 진행 중입니다.</div>
      ) : null}

      <div className="grid2">
        <section data-testid="criteria">
          <h2>완료 조건</h2>
          <p className="muted small">
            네 가지 판단을 분리해 보여줍니다: 기계적 검증(사실) · GPT 판단(권고) · 인간 판정(결정). 인간
            판정의 기본값은 ‘미확인’이며 자동으로 바뀌지 않습니다.
          </p>
          <p className="small" data-testid="checks-summary">
            기계적 검증:{' '}
            {checks.data?.checks.length
              ? checks.data.checks.map((c) => `${c.name} ${c.status}`).join(' · ')
              : '미실행'}
          </p>
          <table className="table small criteria-matrix">
            <thead>
              <tr>
                <th>완료 조건</th>
                <th>기계적 검증</th>
                <th>GPT 판단 (권고)</th>
                <th>인간 판정</th>
              </tr>
            </thead>
            <tbody>
              {t.acceptanceCriteria.map((c, i) => {
                const v = latestMark.get(i) ?? 'UNKNOWN';
                const g = gptCriteria.find((x) => x.index === i);
                const linkedChecks = (g?.evidenceRefs ?? [])
                  .filter((r) => r.startsWith('check:'))
                  .map((r) => checks.data?.checks.find((ch) => `check:${ch.name}` === r))
                  .filter((x): x is NonNullable<typeof x> => Boolean(x));
                const a = g ? ASSESSMENT_LABEL[g.assessment] : undefined;
                return (
                  <tr key={i} data-verdict={v} data-gpt={g?.assessment ?? ''}>
                    <td>{c}</td>
                    <td>
                      {linkedChecks.length ? (
                        linkedChecks.map((ch) => (
                          <Badge key={ch.name} tone={CHECK_TONE[ch.status] ?? 'neutral'}>
                            {ch.name}: {CHECK_LABEL[ch.status]}
                          </Badge>
                        ))
                      ) : (
                        <span className="muted">연결된 검증 없음</span>
                      )}
                    </td>
                    <td>
                      {a ? (
                        <Badge tone={a.tone}>{a.text}</Badge>
                      ) : (
                        <span className="muted">GPT 리뷰 없음</span>
                      )}
                      {g?.evidenceRefs.length ? (
                        <div>
                          {g.evidenceRefs.map((r) => (
                            <RefLink key={r} refId={r} runId={run.id} />
                          ))}
                        </div>
                      ) : null}
                    </td>
                    <td>
                      <div className="row">
                        {VERDICTS.map((option) => (
                          <button
                            key={option}
                            className={`btn btn-small ${v === option ? 'btn-selected' : ''}`}
                            onClick={async () => {
                              await apiPost(
                                `tasks/${encodeURIComponent(t.id)}/criteria`,
                                { project: t.projectId, runId: run.id, index: i, verdict: option },
                                csrf,
                              );
                              await task.reload();
                            }}
                          >
                            {VERDICT_LABEL[option]}
                          </button>
                        ))}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <h2>검증 방법 (명세)</h2>
          {t.verification.length ? (
            <ul>
              {t.verification.map((v, i) => (
                <li key={i}>{v}</li>
              ))}
            </ul>
          ) : (
            <p className="muted">명세에 검증 방법이 없습니다.</p>
          )}
          <h2>제외 범위</h2>
          <ul>
            {t.outOfScope.map((v, i) => (
              <li key={i}>{v}</li>
            ))}
          </ul>
        </section>

        <section>
          <h2>실행 결과</h2>
          <dl className="meta">
            <dt>Run 상태</dt>
            <dd>
              <RunBadge status={run.status} />
            </dd>
            <dt>종료 코드</dt>
            <dd>{run.exitCode ?? '-'}</dd>
            <dt>오류</dt>
            <dd>{run.errorCode ? `[${run.errorCode}] ${run.errorMessage ?? ''}` : '-'}</dd>
            <dt>턴 / 비용</dt>
            <dd>
              {resultPayload.numTurns ?? '-'} 턴 /{' '}
              {typeof resultPayload.totalCostUsd === 'number'
                ? `$${resultPayload.totalCostUsd.toFixed(4)}`
                : '기록 없음'}
            </dd>
          </dl>
          <h3>Claude 최종 보고</h3>
          {result ? (
            <div className="quote">
              <LongText text={resultPayload.result ?? ''} limit={1200} />
              <div className="muted small">Claude의 자기 보고입니다 — 검증된 사실이 아닙니다.</div>
            </div>
          ) : (
            <p className="muted">결과 메시지가 기록되지 않았습니다.</p>
          )}

          <h3>실행된 명령 (증거)</h3>
          <p className="muted small">
            명령 실행 자체는 통과를 의미하지 않습니다. ‘도구 오류 없음’은 도구가 오류를 보고하지 않았다는 뜻일
            뿐이며, 테스트 결과는 명령 출력으로 직접 확인하세요.
          </p>
          {commands.length ? (
            <ul className="evidence" data-testid="evidence">
              {commands.map((c) => (
                <li key={c.toolUseId}>
                  <Badge tone={c.outcome === 'ERROR' ? 'bad' : c.outcome === 'OK' ? 'neutral' : 'warn'}>
                    {c.outcome === 'ERROR'
                      ? '도구 오류'
                      : c.outcome === 'OK'
                        ? '도구 오류 없음'
                        : '결과 미기록'}
                  </Badge>{' '}
                  <span className="mono small">{c.command}</span>{' '}
                  <Link className="small" href={`/runs/${run.id}#seq-${c.startedSeq}`}>
                    #{c.startedSeq}
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">셸 명령 실행 기록이 없습니다.</p>
          )}
          {warnings.length ? (
            <>
              <h3>경고 {warnings.length}</h3>
              <ul>
                {warnings.slice(0, 50).map((w) => (
                  <li key={w.sequence} className="small">
                    [{String((w.payload as { code?: string }).code)}]{' '}
                    {String((w.payload as { message?: string }).message ?? '')}
                  </li>
                ))}
              </ul>
            </>
          ) : null}

          <h2>변경 사항</h2>
          <Status loading={changes.loading} error={changes.error} />
          {changes.data?.changes ? (
            <>
              <p className="muted small">
                base {changes.data.changes.baseCommit.slice(0, 12)} →{' '}
                {changes.data.changes.headCommit?.slice(0, 12) ?? '-'}
                {changes.data.changes.diffTruncated ? ' · 전체 diff가 수집 시 잘림' : ''}
              </p>
              <FileList files={changes.data.changes.files} runId={run.id} />
            </>
          ) : changes.data ? (
            <p className="muted">변경 사항이 수집되지 않았습니다.</p>
          ) : null}
        </section>
      </div>

      <SupervisorPanel
        runId={run.id}
        projectId={t.projectId}
        taskId={t.id}
        runFinished={!ACTIVE_RUN.has(run.status)}
      />

      <section className="controls">
        <ConfirmButton
          label="작업 승인 (병합 아님)"
          title={`${t.id} 승인`}
          testId="approve-task"
          disabled={t.status !== 'AWAITING_REVIEW'}
          body={
            <p>
              Task를 COMPLETED로 표시합니다. <b>Git merge는 일어나지 않습니다.</b>
            </p>
          }
          confirmLabel="승인"
          onConfirm={async () => {
            await apiPost(
              `tasks/${encodeURIComponent(t.id)}/approve`,
              { project: t.projectId, confirm: true },
              csrf,
            );
            await task.reload();
          }}
        />
        <ConfirmButton
          label="수정 필요 (READY로 되돌리기)"
          title={`${t.id} 재개`}
          testId="reopen-task"
          danger
          disabled={t.status !== 'AWAITING_REVIEW' && t.status !== 'COMPLETED'}
          body={<p>작업을 READY로 되돌립니다. 새 Run은 자동으로 시작되지 않습니다.</p>}
          confirmLabel="되돌리기"
          onConfirm={async () => {
            await apiPost(
              `tasks/${encodeURIComponent(t.id)}/reopen`,
              { project: t.projectId, confirm: true },
              csrf,
            );
            await task.reload();
          }}
        />
        {t.status !== 'AWAITING_REVIEW' ? (
          <span className="muted small">승인은 검토 대기(AWAITING_REVIEW) 상태에서만 가능합니다</span>
        ) : null}
      </section>

      <NotesPanel
        projectId={t.projectId}
        taskId={t.id}
        runId={run.id}
        actions={actions}
        onSaved={task.reload}
      />
    </>
  );
}
