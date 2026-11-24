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
 * Query-string scope recorded by the daemon's ledger for EVERY message of a project's chat
 * (see CHAT_TASK_SCOPE in src/supervisor/project-chat-context.ts) — one stable scope per
 * project, never a synthetic per-message id, so the per-task budget cap applies to the whole
 * thread instead of resetting on every send.
 */
const CHAT_LEDGER_SCOPE = '__project_chat__';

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
  const status = useApi<SupervisorStatusDTO>(
    `supervisor/status?project=${encodeURIComponent(projectId)}&task=${encodeURIComponent(CHAT_LEDGER_SCOPE)}`,
    4000,
  );
  const thread = useApi<ProjectChatThreadDTO>(`projects/${encodeURIComponent(projectId)}/chat`, 3000);
  const mode = status.data ? MODE_LABEL[status.data.mode] ?? { text: status.data.mode, tone: 'neutral' as const } : undefined;

  return (
    <section data-testid="project-chat-panel" key={projectId}>
      <h2>프로젝트 채팅</h2>
      <p className="muted small">
        이 대화는 Task 선택과 무관하게 프로젝트 단위로 저장됩니다. 페이지를 열거나 새로고침하는 것만으로는 절대 GPT를
        호출하지 않습니다 — 현재 예산 정책상 프로젝트 채팅은 유료 GPT 요청 최대 2회(프로젝트당 누적)입니다. 전송 버튼을 누르고 전송 내용 미리보기에서 동의해야만 실제(또는 Fake) 모델 호출이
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
      {thread.data?.requests
        .filter((r) => r.status === 'BLOCKED' || r.status === 'FAILED')
        .slice(0, 3)
        .map((r) => (
          <div key={r.id} className="notice notice-warn small" data-testid="project-chat-blocked">
            {STATUS_LABEL[r.status]?.text}: {r.blockReason ? BLOCK_LABEL[r.blockReason] ?? r.blockReason : r.errorCode}
          </div>
        ))}

      <div className="row">
        <textarea
          value={text}
          maxLength={1000}
          onChange={(e) => setText(e.target.value)}
          placeholder="프로젝트에 대해 질문하세요 (최대 1000자)"
          data-testid="project-chat-text"
        />
        <TransferDialog
          label="보내기"
          title="프로젝트 채팅 — 전송 내용 확인"
          testId="project-chat-send"
          disabled={!text.trim()}
          loadPreview={() => apiPost<PreviewDTO>(`projects/${encodeURIComponent(projectId)}/chat/preview`, { text }, csrf)}
          submit={async (p) => {
            await apiPost(`projects/${encodeURIComponent(projectId)}/chat/messages`, { text, ...p }, csrf);
            setText('');
            await thread.reload();
          }}
        />
      </div>
    </section>
  );
}
