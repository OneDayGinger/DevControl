'use client';
import { useRouter } from 'next/navigation';
import type { RunDTO, VerificationsDTO } from '@core/api/contracts';
import { useCsrf } from '@/components/session';
import { Badge, ConfirmButton, Status } from '@/components/ui';
import { apiPost, useApi } from '@/lib/client/api';
import { deriveRunProposals } from '@/lib/chat';
import { formatTime } from '@/lib/labels';
import { INDEPENDENT_VERDICT_LABEL } from '@/components/supervisor/labels';

/**
 * Typed proposals bound to one run's current state — never authored by GPT, never executed
 * automatically. Each Confirm calls the same guarded daemon route the CLI uses; that route alone
 * decides eligibility, idempotency and concurrency (stale/duplicate confirms come back as an
 * error here, not as a silent no-op or a bypass). Cancel is simply not confirming — nothing is
 * created until the operator clicks through the dialog.
 */
export function ProposalsPanel({ run, onChanged }: { run: RunDTO; onChanged: () => Promise<void> }) {
  const csrf = useCsrf();
  const router = useRouter();
  const verifications = useApi<VerificationsDTO>(`runs/${run.id}/verifications`, 5000);
  const proposals = deriveRunProposals(run, verifications.data?.verifications ?? []);

  // Do not offer a potentially stale action while the current run's verification state
  // is unavailable. The daemon still makes the authoritative decision on confirmation.
  if (verifications.loading && !verifications.data) {
    return <Status loading />;
  }
  if (verifications.error || !verifications.data) {
    return (
      <div data-testid="proposals-unavailable">
        <Status error={verifications.error} />
        <p className="muted small">검증 기록을 조회할 수 없어 실행 제안을 표시하지 않습니다.</p>
      </div>
    );
  }

  if (!proposals.length) {
    return (
      <p className="muted small" data-testid="no-proposals">
        이 Run({run.status})에 대한 제안이 없습니다 — Run이 끝나야 재개나 독립 검증을 제안할 수 있습니다.
      </p>
    );
  }

  return (
    <div data-testid="proposals">
      <Status error={verifications.error} />
      {proposals.map((p) =>
        p.kind === 'RESUME' ? (
          <div className="card" key="resume" data-testid="proposal-resume" data-run-id={p.runId}>
            <div className="row between">
              <div>
                <b>제안: Run 재개</b> <span className="muted small mono">source {p.runId.slice(0, 8)}</span>
              </div>
              <ConfirmButton
                label="재개 제안 검토"
                title="Run 재개 — 확인"
                testId="confirm-resume"
                body={
                  <>
                    <p>
                      Run <span className="mono">{p.runId}</span>의 마지막 체크포인트에서 새 worktree를 만들고
                      Claude Code를 다시 시작합니다. 원본 Run과 이벤트는 바뀌지 않습니다.
                    </p>
                    <p className="muted small">
                      서버가 자격·드리프트·정책 위반을 다시 확인합니다. 이미 재개된 Run이면 기존 결과를
                      그대로 돌려줍니다(중복 생성 없음).
                    </p>
                  </>
                }
                confirmLabel="재개"
                onConfirm={async () => {
                  const res = await apiPost<{ run: RunDTO }>(`runs/${p.runId}/resume`, { confirm: true }, csrf);
                  await onChanged();
                  router.push(`/runs/${res.run.id}`);
                }}
              />
            </div>
          </div>
        ) : (
          <div className="card" key="verify" data-testid="proposal-verify" data-run-id={p.runId}>
            <div className="row between">
              <div>
                <b>제안: 독립 검증 실행</b> <span className="muted small mono">source {p.runId.slice(0, 8)}</span>
              </div>
              <ConfirmButton
                label="독립 검증 제안 검토"
                title="독립 검증 실행 — 확인"
                testId="confirm-verify"
                body={
                  <>
                    <p>
                      project.yaml에 승인된 verification.commands를 이 Run의 불변 체크포인트에서 이 호스트상에
                      실행합니다(HOST_RESTRICTED는 샌드박스가 아닙니다). GPT를 호출하지 않고, Run.status나
                      작업 승인 상태를 바꾸지 않습니다.
                    </p>
                  </>
                }
                confirmLabel="실행"
                onConfirm={async () => {
                  await apiPost(`runs/${p.runId}/verify-independent`, { confirm: true }, csrf);
                  await verifications.reload();
                }}
              />
            </div>
            {p.latest ? (
              <div className="small" data-testid="latest-verification" data-verification-id={p.latest.id}>
                최근 기록: <span className="mono">{p.latest.id.slice(0, 8)}</span>{' '}
                <Badge tone={INDEPENDENT_VERDICT_LABEL[p.latest.status]?.tone ?? 'neutral'}>
                  {INDEPENDENT_VERDICT_LABEL[p.latest.status]?.text ?? p.latest.status}
                </Badge>{' '}
                <span className="muted">{formatTime(p.latest.startedAt)}</span>
                {p.latest.blockReason ? (
                  <div className="muted">
                    {p.latest.blockReason}
                    {p.latest.blockDetail ? ` — ${p.latest.blockDetail}` : ''}
                  </div>
                ) : null}
              </div>
            ) : (
              <p className="muted small">아직 이 Run에 대한 독립 검증 기록이 없습니다.</p>
            )}
          </div>
        ),
      )}
    </div>
  );
}
