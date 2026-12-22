import type { DesignRevision, FileDiff } from '@vibelog/core';
import { useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { SummaryLines } from './Changes.js';
import { summarize, type SummaryLine } from './summary.js';

/** Who made a version, in the writer's words. */
const SOURCE: Record<DesignRevision['source'], string> = {
  system: 'Start',
  ai: 'AI',
  manual: 'You',
  agent: 'Agent',
};
/** Lines of a version's summary in the list; its Changes button shows the rest. */
const LINES = 3;

/** A version's summary; `first` for the design the blog started with. */
type Summary = { first: true } | { first: false; lines: SummaryLine[] };

/**
 * The newest older version with the same files, for a version that was restored or built again:
 * read from the designs themselves, so it holds however the writer got back to it.
 */
export function sameDesign(
  revisions: readonly DesignRevision[],
  index: number,
): DesignRevision | undefined {
  const hash = revisions[index]?.workspaceHash;
  return revisions.slice(index + 1).find((revision) => revision.workspaceHash === hash);
}

const when = (revision: DesignRevision) => new Date(revision.createdAt).toLocaleString();

function Version({
  sessionId,
  revision,
  same,
  current,
  disabled,
  summaries,
  onDiff,
  onRestore,
}: {
  sessionId: string;
  revision: DesignRevision;
  same: DesignRevision | undefined;
  current: boolean;
  disabled: boolean;
  /** Summaries already read; a version never changes, so one read is enough. */
  summaries: Map<string, Summary>;
  onDiff: () => void;
  onRestore: () => void;
}) {
  const item = useRef<HTMLLIElement>(null);
  const [summary, setSummary] = useState(() => summaries.get(revision.id) ?? null);
  // Read when the version comes into view: a long history does not load at once.
  useEffect(() => {
    if (summary || !item.current) return undefined;
    let stopped = false;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      api.revisionFiles(sessionId, revision.id).then(
        ({ first, before, after }) => {
          const read: Summary = first
            ? { first }
            : { first, lines: summarize(before, after).lines };
          summaries.set(revision.id, read);
          if (!stopped) setSummary(read);
        },
        // Without a summary the version still has its date, its request and its buttons.
        () => undefined,
      );
    });
    observer.observe(item.current);
    return () => {
      stopped = true;
      observer.disconnect();
    };
  }, [sessionId, revision.id, summary, summaries]);
  return (
    <li ref={item} data-current={current}>
      <div>
        <strong>{when(revision)}</strong> <span className="badge">{SOURCE[revision.source]}</span>
        {current ? <span className="badge">current</span> : null}
        {same ? <p className="same">Same design as {when(same)}</p> : null}
        {revision.prompt ? <p className="prompt">{revision.prompt}</p> : null}
        {summary?.first ? <p className="prompt">The design this blog started with.</p> : null}
        {summary && !summary.first && summary.lines.length ? (
          <SummaryLines lines={summary.lines} limit={LINES} />
        ) : null}
      </div>
      <button type="button" onClick={onDiff}>
        Changes
      </button>
      <button type="button" onClick={onRestore} disabled={disabled || current}>
        Restore
      </button>
    </li>
  );
}

/** The versions of the design, newest first, with what each one changed (ADR-041). */
export function History({
  sessionId,
  revisions,
  currentId,
  disabled,
  diff,
  onDiff,
  onRestore,
}: {
  sessionId: string;
  revisions: readonly DesignRevision[];
  currentId: string;
  disabled: boolean;
  diff: { revision: DesignRevision; files: FileDiff[] } | null;
  onDiff: (revision: DesignRevision) => void;
  onRestore: (revision: DesignRevision) => void;
}) {
  const [summaries] = useState(() => new Map<string, Summary>());
  return (
    <>
      <ol className="studio-history">
        {revisions.map((revision, index) => (
          <Version
            key={revision.id}
            sessionId={sessionId}
            revision={revision}
            same={sameDesign(revisions, index)}
            current={revision.id === currentId}
            disabled={disabled}
            summaries={summaries}
            onDiff={() => {
              onDiff(revision);
            }}
            onRestore={() => {
              onRestore(revision);
            }}
          />
        ))}
      </ol>
      {diff ? (
        <div className="studio-diff">
          <h3>Changes in this revision</h3>
          {diff.files.length ? (
            diff.files.map((file) => (
              <details key={file.path} open>
                <summary>
                  {file.path} <small>{file.status}</small>
                </summary>
                <pre>
                  {file.lines.map((line, index) => (
                    <span key={String(index)} data-kind={line.kind}>
                      {line.kind === 'added' ? '+ ' : line.kind === 'removed' ? '- ' : '  '}
                      {line.text}
                      {'\n'}
                    </span>
                  ))}
                </pre>
              </details>
            ))
          ) : (
            <p className="studio-empty">No file changes.</p>
          )}
        </div>
      ) : null}
    </>
  );
}
