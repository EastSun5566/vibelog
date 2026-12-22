import { Fragment, useEffect, useRef, useState } from 'react';
import type { RuleChange } from './rules.js';
import { lineText, type DesignSummary, type SummaryDetail, type SummaryLine } from './summary.js';

/**
 * Where a changed rule stands against the picked element; `every` for `*` rules, which reach all
 * elements, and `unchecked` for one the frame cannot match (too long, or past its limit).
 */
export type Reach = 'inside' | 'parent' | 'outside' | 'every' | 'unchecked';

/**
 * Outlines a line's elements in the preview, and scrolls to the first one with `reveal`; null
 * clears it. Answers how many the page shows, or null when unknown.
 */
export type Highlighter = (
  line: Pick<SummaryLine, 'selectors' | 'tokens'> | null,
  reveal: boolean,
) => Promise<number | null>;

/** How many lines a summary shows, in the AI panel and in History. */
const MAX_LINES = 8;
/** How many changed rules the panel lists. */
const MAX_LISTED_RULES = 12;

const REACH_TEXT: Record<Reach, string> = {
  inside: 'this element',
  parent: 'a parent: may reach more',
  outside: 'outside your selection',
  every: 'every element',
  unchecked: 'not checked',
};

const CHANGE_TEXT: Record<RuleChange['change'], string> = {
  added: 'Added',
  changed: 'Changed',
  removed: 'Removed',
};

function Value({ text, color = false }: { text: string; color?: boolean | undefined }) {
  return (
    <span className="studio-summary-value">
      {color ? (
        <span className="studio-summary-swatch" aria-hidden="true" style={{ background: text }} />
      ) : null}
      {text}
    </span>
  );
}

function Detail({ detail }: { detail: SummaryDetail }) {
  const { text, from, to, color } = detail;
  return (
    <>
      {text}
      {text && (from ?? to) !== undefined ? ' ' : null}
      {from === undefined ? null : (
        <>
          <Value text={from} color={color} /> →{' '}
        </>
      )}
      {to === undefined ? null : <Value text={to} color={color} />}
    </>
  );
}

function Line({ line }: { line: SummaryLine }) {
  return (
    <>
      <strong>
        {line.label.map((part, index) =>
          part.code ? (
            <code key={String(index)}>{part.text}</code>
          ) : (
            <Fragment key={String(index)}>{part.text}</Fragment>
          ),
        )}
        :
      </strong>{' '}
      {line.details.map((detail, index) => (
        <Fragment key={String(index)}>
          {index ? ', ' : null}
          <Detail detail={detail} />
        </Fragment>
      ))}
    </>
  );
}

/** The lines of a summary (ADR-041); with a highlighter, pointing at one outlines its elements. */
export function SummaryLines({
  lines,
  limit = MAX_LINES,
  onHighlight,
  isOutside,
}: {
  lines: readonly SummaryLine[];
  limit?: number;
  onHighlight?: Highlighter | undefined;
  /** Whether every rule of the line is outside the element the request was about. */
  isOutside?: (line: SummaryLine) => boolean;
}) {
  /** The line pointed at, and how many elements of the page it reaches. */
  const [active, setActive] = useState<{ key: string; count: number | null } | null>(null);
  const turn = useRef(0);
  const pointing = useRef(false);
  const highlight = useRef(onHighlight);
  highlight.current = onHighlight;
  const point = (line: SummaryLine, reveal: boolean) => {
    turn.current += 1;
    pointing.current = true;
    const now = turn.current;
    setActive((current) => (current?.key === line.key ? current : { key: line.key, count: null }));
    void highlight.current?.(line, reveal).then((count) => {
      if (now === turn.current) setActive({ key: line.key, count });
    });
  };
  const clear = () => {
    if (!pointing.current) return;
    pointing.current = false;
    turn.current += 1;
    setActive(null);
    void highlight.current?.(null, false);
  };
  // Lines that go away (a new run, another panel) take their outline with them.
  useEffect(
    () => () => {
      if (pointing.current) void highlight.current?.(null, false);
    },
    [],
  );
  const more = lines.length - limit;
  return (
    <ul className="studio-summary">
      {lines.slice(0, more > 0 ? limit : lines.length).map((line) => (
        <li key={line.key}>
          {onHighlight && line.selectors.length ? (
            <button
              type="button"
              title="Show where in the preview"
              onMouseEnter={() => {
                point(line, false);
              }}
              onMouseLeave={clear}
              onFocus={() => {
                point(line, false);
              }}
              onBlur={clear}
              onClick={() => {
                point(line, true);
              }}
            >
              <Line line={line} />
            </button>
          ) : (
            <span>
              <Line line={line} />
            </span>
          )}
          {isOutside?.(line) ? <em> {REACH_TEXT.outside}</em> : null}
          {active?.key === line.key && active.count === 0 ? <em> Not on this page</em> : null}
        </li>
      ))}
      {more > 0 ? (
        <li>
          <span
            title={lines
              .slice(limit)
              .map((line) => lineText(line))
              .join('\n')}
          >
            and {String(more)} more change{more === 1 ? '' : 's'}
          </span>
        </li>
      ) : null}
    </ul>
  );
}

/** What a run changed, in words, then rule by rule for those who read CSS (ADR-039, ADR-041). */
export function Changes({
  summary,
  reach,
  label,
  onHighlight,
}: {
  summary: DesignSummary;
  /** For a scoped run: each rule's reach, in the order of `changes.rules`; null if unchecked. */
  reach: readonly Reach[] | null;
  label: string | null;
  onHighlight?: Highlighter | undefined;
}) {
  const { changes, lines } = summary;
  if (!lines.length) return null;
  const outside = reach?.filter((item) => item === 'outside').length ?? 0;
  return (
    <div className="studio-ai-changes">
      <h4>
        What changed
        {label && outside ? (
          <small>
            {' '}
            · {String(outside)} rule{outside === 1 ? '' : 's'} outside {label}
          </small>
        ) : null}
      </h4>
      <SummaryLines
        lines={lines}
        onHighlight={onHighlight}
        isOutside={(line) =>
          line.rules.length > 0 && line.rules.every((index) => reach?.[index] === 'outside')
        }
      />
      {changes.rules.length || changes.tokens.length ? (
        <details open={outside > 0}>
          <summary>Show every rule</summary>
          <ul>
            {changes.rules.slice(0, MAX_LISTED_RULES).map((item, index) => (
              <li
                key={`${item.path}:${item.context}:${item.selector}:${String(index)}`}
                data-reach={reach?.[index]}
              >
                {CHANGE_TEXT[item.change]} <code>{item.selector}</code>
                {item.context ? <small> {item.context}</small> : null} <small>{item.path}</small>
                {reach?.[index] ? <em> {REACH_TEXT[reach[index]]}</em> : null}
              </li>
            ))}
            {changes.rules.length > MAX_LISTED_RULES ? (
              <li>and {String(changes.rules.length - MAX_LISTED_RULES)} more rules</li>
            ) : null}
            {changes.tokens.map((item) => (
              <li key={`${item.path}:${item.name}`} data-reach={label ? 'shared' : undefined}>
                <code>{item.name}</code>: {item.before ?? 'none'} → {item.after ?? 'none'}{' '}
                <em>affects the whole design</em>
              </li>
            ))}
            {changes.files.length ? <li>Layout files: {changes.files.join(', ')}</li> : null}
          </ul>
        </details>
      ) : null}
    </div>
  );
}
