'use client';
import { useEffect, useState } from 'react';
import type { FileChangeDTO, FileDiffDTO } from '@core/api/contracts';
import { useApi } from '@/lib/client/api';
import { Badge, Status } from './ui';

const CHANGE_LABEL: Record<FileChangeDTO['changeType'], string> = {
  ADDED: '추가',
  MODIFIED: '수정',
  DELETED: '삭제',
  RENAMED: '이름 변경',
  COPIED: '복사',
  TYPE_CHANGED: '유형 변경',
};

/** Diff text rendered line by line as plain text (never as HTML). */
function DiffView({ runId, path }: { runId: string; path: string }) {
  const { data, error, loading } = useApi<FileDiffDTO>(
    `runs/${encodeURIComponent(runId)}/file-diff?path=${encodeURIComponent(path)}`,
  );
  if (!data) return <Status loading={loading} error={error} />;
  return (
    <div className="diff" data-testid="diff">
      {data.truncated ? (
        <div className="notice notice-warn">
          diff가 커서 일부만 표시합니다 ({data.totalLines.toLocaleString()}줄,{' '}
          {data.totalBytes.toLocaleString()} bytes). 전체는{' '}
          <code>devcontrol run diff {runId.slice(0, 8)}</code>로 확인하세요.
        </div>
      ) : null}
      {data.sourceTruncated ? (
        <div className="notice notice-warn">수집 시점에 전체 diff가 잘렸습니다.</div>
      ) : null}
      {!data.found ? <div className="muted">diff 구간을 찾을 수 없습니다.</div> : null}
      <pre>
        {data.diff.split('\n').map((line, i) => (
          <span
            key={i}
            className={
              line.startsWith('+') && !line.startsWith('+++')
                ? 'add'
                : line.startsWith('-') && !line.startsWith('---')
                  ? 'del'
                  : line.startsWith('@@')
                    ? 'hunk'
                    : undefined
            }
          >
            {line}
            {'\n'}
          </span>
        ))}
      </pre>
    </div>
  );
}

export function FileList({ files, runId }: { files: FileChangeDTO[]; runId?: string }) {
  const [open, setOpen] = useState<string>();
  // Evidence links point here as "#file=<path>"; open that file's diff if it is in the list.
  useEffect(() => {
    const fromHash = () => {
      const m = /^#file=(.+)$/.exec(window.location.hash);
      if (!m) return;
      const p = decodeURIComponent(m[1] as string);
      if (files.some((f) => f.path === p)) setOpen(p);
    };
    fromHash();
    window.addEventListener('hashchange', fromHash);
    return () => window.removeEventListener('hashchange', fromHash);
  }, [files]);
  if (files.length === 0) return <p className="muted">변경된 파일이 없습니다.</p>;
  return (
    <div>
      <h3>변경 파일 {files.length}개</h3>
      <ul className="files" data-testid="files">
        {files.map((f) => (
          <li key={f.path} data-change={f.changeType} data-binary={f.binary}>
            <Badge tone={f.changeType === 'DELETED' ? 'bad' : f.changeType === 'ADDED' ? 'good' : 'neutral'}>
              {CHANGE_LABEL[f.changeType]}
            </Badge>{' '}
            {runId && !f.binary ? (
              <button className="link mono" onClick={() => setOpen(open === f.path ? undefined : f.path)}>
                {f.oldPath ? `${f.oldPath} → ` : ''}
                {f.path}
              </button>
            ) : (
              <span className="mono">
                {f.oldPath ? `${f.oldPath} → ` : ''}
                {f.path}
              </span>
            )}{' '}
            <span className="muted small">
              {f.binary ? '바이너리 (내용 표시 안 함)' : `+${f.additions ?? 0} −${f.deletions ?? 0}`}
            </span>
            {f.protectedPathViolation ? (
              <>
                {' '}
                <Badge tone="bad">보호 경로 위반</Badge>
              </>
            ) : null}
            {runId && open === f.path ? <DiffView runId={runId} path={f.path} /> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
