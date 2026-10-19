'use client';
import Link from 'next/link';

/**
 * Evidence reference -> navigation. Refs are untrusted model output: rendered as text, and only
 * turned into same-origin links of a fixed shape (never file:// or arbitrary URLs).
 */
export function RefLink({ refId, runId }: { refId: string; runId?: string }) {
  const diff = /^diff:(.+?)(?::L\d+(?:-L?\d+)?)?$/.exec(refId);
  const event = /^event:[0-9a-f]{8}:(\d+)$/.exec(refId);
  const check = /^check:([A-Za-z0-9._-]+)$/.exec(refId);
  if (runId && diff) {
    // Plain anchor on purpose: a same-page hash change must fire `hashchange` (next/link uses
    // pushState, which does not), so FileList can open the referenced file.
    return (
      <a className="ref mono" href={`/runs/${runId}/review#file=${encodeURIComponent(diff[1] as string)}`}>
        {refId}
      </a>
    );
  }
  if (runId && event) {
    return (
      <Link className="ref mono" href={`/runs/${runId}#seq-${event[1]}`}>
        {refId}
      </Link>
    );
  }
  if (check) {
    return (
      <a className="ref mono" href={`#check-${check[1]}`}>
        {refId}
      </a>
    );
  }
  return <span className="ref mono">{refId}</span>;
}
