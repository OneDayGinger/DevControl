'use client';
import { useState } from 'react';
import type { PreviewDTO, ProjectChatThreadDTO, SupervisorStatusDTO } from '@core/api/contracts';
import { useCsrf } from '@/components/session';
import { Badge, LongText, Status } from '@/components/ui';
import { BLOCK_LABEL, MODE_LABEL, STATUS_LABEL } from '@/components/supervisor/labels';
import { TransferDialog } from '@/components/supervisor/TransferDialog';
import { apiPost, useApi } from '@/lib/client/api';
import { formatTime } from '@/lib/labels';

/**
 * The first independently usable project-scoped chat: visible and usable as soon as a project
 * is selected, with zero Tasks. Loading or polling this panel never calls GPT by itself — only
 * an explicit Send, after the human confirms the preview, can reach the model, and only when
 * GPT is enabled/approved and within budget. A disabled/blocked send is shown truthfully; it is
 * never stored as if GPT had answered.
 */
export function ProjectChatPanel({ projectId }: { projectId: string }) {
  const csrf = useCsrf();
  const [text, setText] = useState('');
  const [intent, setIntent] = useState<'CHAT' | 'PLAN'>('CHAT');
  const [sourceFiles, setSourceFiles] = useState('');
  const [approvalError, setApprovalError] = useState('');
  const [approving, setApproving] = useState(false);
  const sourcePaths = sourceFiles.split(/\r?\n/).map(p => p.trim()).filter(Boolean);
  const requestFields = { text, intent, ...(intent === 'PLAN' ? { contextFiles: sourcePaths } : {}) };
  const status = useApi<SupervisorStatusDTO>(
    `supervisor/status?project=${encodeURIComponent(projectId)}`,
    4000,
  );
  const thread = useApi<ProjectChatThreadDTO>(`projects/${encodeURIComponent(projectId)}/chat`, 3000);
  const mode = status.data ? MODE_LABEL[status.data.mode] ?? { text: status.data.mode, tone: 'neutral' as const } : undefined;

  const active = (thread.data?.requests ?? []).filter(r => ['QUEUED', 'PREPARING', 'RUNNING'].includes(r.status));

  return (
    <section data-testid="project-chat-panel" key={projectId}>
      <h2>프로젝트 채팅</h2>
      <p className="muted small">
        이 대화는 Task 선택과 무관하게 프로젝트 단위로 저장됩니다. 페이지를 열거나 새로고침하는 것만으로는 절대 GPT를
        호출하지 않습니다 — 프로젝트 채팅에는 일일·월간·프로젝트 비용·평생 예산 제한이 적용됩니다 (개별 Task당 제한은 별도). 전송 버튼을 누르고 전송 내용 미리보기에서 동의해야만 실제(또는 Fake) 모델 호출이
        이루어집니다. GPT가 꺼져 있거나 한도를 초과하면 가짜 답변 대신 차단 이유를 그대로 보여줍니다.
      </p>
      <div className="row" data-testid="project-chat-status">
        {mode ? <Badge tone={mode.tone}>GPT {mode.text}</Badge> : <Status loading={status.loading} error={status.error} />}
      </div>

      <Status error={thread.error} />
      <ul className="thread" data-testid="project-chat-thread">
        {thread.data?.messages.map((m, i) => (
          <li key={i} data-role={m.role}>
            <Badge tone={m.role === 'human' ? 'neutral' : 'active'}>{m.role === 'human' ? '사람' : 'GPT (권고)'}</Badge>{' '}
            <span className="muted small">{formatTime(m.createdAt)}</span>
            <div>
              <LongText text={m.content} limit={1200} />
            </div>
          </li>
        ))}
      </ul>
      {thread.data && !thread.data.messages.length ? (
        <p className="muted small">아직 메시지가 없습니다. 아래에서 첫 메시지를 보내보세요.</p>
      ) : null}
      <section data-testid="project-chat-requests" aria-live="polite">
        <h3>최근 요청 상태</h3>
        {active.length ? <p className="small">GPT 요청 {active.length}건 처리 중입니다. 자동 재전송하지 않습니다.</p> : null}
        {(thread.data?.requests ?? []).filter((r, i) => i < 5 || active.some(a => a.id === r.id)).map(r => (
          <div key={r.id} className={r.status === 'FAILED' || r.status === 'BLOCKED' ? 'notice notice-warn small' : 'notice small'} data-testid={r.status === 'FAILED' || r.status === 'BLOCKED' ? 'project-chat-blocked' : 'project-chat-request'}>
            <Badge tone={STATUS_LABEL[r.status]?.tone ?? 'neutral'}>{STATUS_LABEL[r.status]?.text ?? r.status}</Badge>{' '}
            <span className="muted small">{formatTime(r.createdAt)} · {r.id.slice(0, 8)}</span>{' '}
            {r.blockReason ? BLOCK_LABEL[r.blockReason] ?? r.blockReason : r.errorCode} {r.errorMessage ?? r.blockDetail ?? ''}
          </div>
        ))}
      </section>

      <section data-testid="project-plans">
        <h3>개발 계획</h3>
        <p className="muted small">계획 승인과 실행 승인은 별개입니다. 실행 승인 후에만 Claude 및 설정된 호스트 검증 명령이 실행됩니다. main 병합은 별도 사용자 작업입니다.</p>
        {approvalError ? <div className="notice notice-bad">{approvalError}</div> : null}
        {thread.data?.plans?.map(plan => {
          const execution = thread.data?.executions?.find(e => e.planId === plan.id);
          const total = Math.min(9, Math.ceil(plan.output.tasks.reduce((n,t) => n+t.worker.maxBudgetUsd,0)*100 - 1e-9)/100);
          return (<article key={plan.id} className="notice" data-testid="project-plan">
            <h4>{plan.output.summary}</h4>
            <Badge tone={plan.status === 'APPROVED' ? 'active' : 'neutral'}>{plan.status}</Badge>{' '}
            <span className="muted small">{plan.provider === 'fake' ? 'Fake — 오프라인 모의 계획' : plan.provider} · base {plan.baseCommit.slice(0, 12)}</span>
            <p className="small">실행 순서: {plan.layers.map(layer => layer.join(' + ')).join(' → ')}</p>
            {plan.output.tasks.map(task => (
              <div key={task.id}>
                <h4>{task.id}: {task.title}</h4>
                <p>{task.objective}</p>
                <p className="small">선행: {task.dependencies.join(', ') || '없음'} · {task.worker.preferred} / {task.worker.complexity} · 최대 {task.worker.maxTurns}턴 / ${task.worker.maxBudgetUsd} (제안 한도)</p>
                <p className="small">읽기 컨텍스트: {task.contextFiles.join(', ') || '없음'}</p>
                <p className="small">수정 허용: {task.allowedPaths.join(', ')}</p>
                <strong className="small">완료 기준</strong><ul>{task.acceptanceCriteria.map((c,i) => <li key={i}>{c}</li>)}</ul>
                <strong className="small">제외 범위</strong><ul>{task.outOfScope.map((c,i) => <li key={i}>{c}</li>)}</ul>
              </div>
            ))}
            <p className="small">계획 합계 제안 한도: ${plan.output.tasks.reduce((n,t) => n+t.worker.maxBudgetUsd, 0).toFixed(2)} (GPT 계획 호출 비용 별도)</p>
            {plan.status === 'DRAFT' ? <button className="btn" disabled={approving} data-testid="project-plan-approve" onClick={async () => {
              if (!window.confirm('이 계획의 내용만 승인합니다. Claude/Qwen 실행이나 병합은 발생하지 않습니다. 승인할까요?')) return;
              setApproving(true); setApprovalError('');
              try { await apiPost(`projects/${encodeURIComponent(projectId)}/plans/${encodeURIComponent(plan.id)}/approve`, { hash: plan.hash, confirm: true }, csrf); await thread.reload(); }
              catch (err) { setApprovalError((err as { message?: string }).message ?? String(err)); }
              finally { setApproving(false); }
            }}>계획 승인 (실행 없음)</button> : <p className="small">승인: {plan.approvedAt ? formatTime(plan.approvedAt) : ''}</p>}
            {execution ? <div data-testid="project-plan-execution">
              <h4>실행: {execution.status}</h4>
              <p className="small">예약한 누적 상한: ${execution.reservedUsd.toFixed(2)} / ${execution.maxBudgetUsd.toFixed(2)} (실제 청구액 아님)</p>
              {execution.steps.map(s => <div key={s.taskId} className="small">{s.plannedId}: {s.status} {s.runId ? <a href={`/runs/${s.runId}`}>Run 상세</a> : null} {s.detail ?? ''}</div>)}
              {execution.candidateCommit ? <p className="small">검토용 커밋: <code>{execution.candidateCommit}</code> (main 미반영)</p> : null}
              {execution.integrationChecks.map((c,i) => <p key={i} className="small">통합 검증 {c.name}: {c.status}</p>)}
              <p className="small">{execution.detail}</p>
              {execution.status === 'RUNNING' ? <button className="btn" disabled={approving} onClick={async () => {
                if (!window.confirm('이 계획의 실행을 중단합니다. 자동 재시작하지 않습니다.')) return;
                setApproving(true); setApprovalError('');
                try { await apiPost(`projects/${encodeURIComponent(projectId)}/plans/${encodeURIComponent(plan.id)}/stop`,{confirm:true},csrf); await thread.reload(); }
                catch (err) { setApprovalError((err as Error).message ?? String(err)); } finally { setApproving(false); }
              }}>실행 중단</button> : null}
            </div> : plan.status === 'APPROVED' && plan.provider !== 'fake' ? <button className="btn" disabled={approving || total<=0 || plan.output.tasks.some(t=>!['sonnet','auto'].includes(t.worker.preferred) || t.worker.maxBudgetUsd<=0)} data-testid="project-plan-execute" onClick={async () => {
              if (!window.confirm(`승인된 계획의 모든 Task를 Claude Sonnet에 위임합니다. 누적 추정 한도 $${total.toFixed(2)}. 소스가 외부 모델에 전달되고 설정된 검증 명령은 호스트에서 실행됩니다(샌드박스 아님). 자동 재시도나 main 병합은 없습니다. 실행할까요?`)) return;
              setApproving(true); setApprovalError('');
              try { await apiPost(`projects/${encodeURIComponent(projectId)}/plans/${encodeURIComponent(plan.id)}/execute`,{hash:plan.hash,confirm:true,maxBudgetUsd:total},csrf); await thread.reload(); }
              catch (err) { setApprovalError((err as Error).message ?? String(err)); } finally { setApproving(false); }
            }}>Sonnet 실행 승인</button> : null}
          </article>);
        })}
      </section>
      <label className="row">요청 유형 <select value={intent} onChange={e => setIntent(e.target.value === 'PLAN' ? 'PLAN' : 'CHAT')} data-testid="project-chat-intent"><option value="CHAT">일반 대화</option><option value="PLAN">개발 계획 생성</option></select></label>
      {intent === 'PLAN' ? <label>추가 소스 컨텍스트 (선택, 최대 3개, 줄마다 정확한 Git 상대 경로)
        <textarea value={sourceFiles} onChange={e => setSourceFiles(e.target.value)} placeholder="src/example.ts" data-testid="project-plan-context-files" />
        <span className="muted small">커밋된 파일의 앞 1200자만 전달. 파일 목록과 실제 전송 내용을 확인한 뒤 동의하세요.</span>
      </label> : null}
      <div className="row">
        <textarea
          value={text}
          maxLength={1000}
          onChange={(e) => setText(e.target.value)}
          placeholder="프로젝트에 대해 질문하세요 (최대 1000자)"
          data-testid="project-chat-text"
        />
        <TransferDialog
          label={intent === 'PLAN' ? '계획 요청' : '보내기'}
          title="프로젝트 채팅 — 전송 내용 확인"
          testId="project-chat-send"
          disabled={active.length > 0 || !text.trim() || (intent === 'PLAN' && sourcePaths.length > 3)}
          loadPreview={() => apiPost<PreviewDTO>(`projects/${encodeURIComponent(projectId)}/chat/preview`, requestFields, csrf)}
          submit={async (p) => {
            await apiPost(`projects/${encodeURIComponent(projectId)}/chat/messages`, { ...requestFields, ...p }, csrf);
            setText('');
            await thread.reload();
          }}
        />
      </div>
    </section>
  );
}
