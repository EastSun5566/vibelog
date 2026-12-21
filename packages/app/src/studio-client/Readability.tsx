import type { ReadabilityIssue, ReadabilityReport as CoreReport } from '@vibelog/core';
import { writeRootTokens } from '@vibelog/core/style';
import { tokenContrast } from './style.js';

/** The readability report of one sequence of the session (ADR-040). */
export interface ReadabilityReport extends CoreReport {
  sequence: number;
}

const TOKEN_LABEL: Readonly<Record<string, string>> = {
  '--text': 'Text',
  '--muted': 'Secondary text',
  '--accent': 'Links',
};
const BACKGROUND_LABEL: Readonly<Record<string, string>> = {
  '--background': 'the background',
  '--surface': 'raised areas',
};

/** What an issue is about, in the writer's terms, e.g. "Secondary text on the background". */
export function issueLabel(issue: ReadabilityIssue): string {
  switch (issue.code) {
    case 'readability.contrast':
      return `${TOKEN_LABEL[issue.token ?? ''] ?? issue.token ?? 'Color'} on ${BACKGROUND_LABEL[issue.against ?? ''] ?? issue.against ?? 'the background'}`;
    case 'readability.font-size':
      return `Text size in ${issue.selector ?? 'a rule'}`;
    case 'readability.line-height':
      return `Line spacing in ${issue.selector ?? 'a rule'}`;
    case 'readability.line-length':
      return 'Line length';
    case 'readability.cjk-font':
      return 'Chinese, Japanese or Korean font';
    default:
      return issue.code;
  }
}

/** The measurement and what it needs, e.g. "3.1:1, needs 4.5:1". */
export function issueDetail(issue: ReadabilityIssue): string {
  switch (issue.code) {
    case 'readability.line-length':
      return `about ${issue.value} characters a line, aim for ${issue.target}`;
    case 'readability.cjk-font':
      return 'none in the body typeface, so each reader’s system picks one';
    default:
      return `${issue.value}, needs ${issue.code === 'readability.contrast' ? '' : 'at least '}${issue.target}`;
  }
}

/**
 * Two reports name the same issue when its code, place and tokens match: `readabilityKey` in
 * core, kept equal by a test.
 */
export const issueKey = (issue: ReadabilityIssue) =>
  [issue.code, issue.path, issue.selector ?? '', issue.token ?? '', issue.against ?? ''].join('\n');

/** The stylesheet with the fixes of these issues written into its first `:root` rule. */
export function applyFixes(css: string, issues: readonly ReadabilityIssue[]): string {
  const values = Object.fromEntries(
    issues.flatMap((issue) => (issue.fix ? [[issue.fix.token, issue.fix.value]] : [])),
  );
  return Object.keys(values).length ? writeRootTokens(css, values) : css;
}

/**
 * The readability card at the top of the Style panel: what the design's CSS gets wrong for
 * reading, with a one-click fix where the fix is a token value, and Source or the AI otherwise.
 */
export function ReadabilityCard({
  report,
  stylesheet,
  css,
  disabled,
  onFix,
  onOpen,
  onAsk,
}: {
  /** Null until the first report arrives. */
  report: ReadabilityReport | null;
  /** The stylesheet the token fixes go to: the design's first. */
  stylesheet: string;
  css: string | undefined;
  disabled: boolean;
  onFix: (css: string) => void;
  onOpen: (issue: ReadabilityIssue) => void;
  /** Puts a request in the AI panel; absent when the AI is off. */
  onAsk?: (prompt: string) => void;
}) {
  if (!report) return null;
  if (!report.issues.length)
    return (
      <p className="readability-ok" role="status">
        Readable: no problems found.
      </p>
    );
  const fixable = report.issues.filter(
    (issue) => issue.fix && issue.path === stylesheet && css !== undefined,
  );
  const fix = (issues: readonly ReadabilityIssue[]) => {
    if (css === undefined) return;
    const next = applyFixes(css, issues);
    if (next !== css) onFix(next);
  };
  return (
    <section className="readability" aria-labelledby="readability-heading">
      <header>
        <h3 id="readability-heading">
          Readability{' '}
          <small>
            {String(report.issues.length)} problem{report.issues.length === 1 ? '' : 's'}
          </small>
        </h3>
        {fixable.length > 1 ? (
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              fix(fixable);
            }}
          >
            Fix all
          </button>
        ) : null}
      </header>
      <ul>
        {report.issues.map((issue) => (
          <li key={issueKey(issue)} data-code={issue.code}>
            <span>
              <strong>{issueLabel(issue)}</strong>: {issueDetail(issue)}
            </span>
            <span className="readability-actions">
              {fixable.includes(issue) ? (
                <button
                  type="button"
                  disabled={disabled}
                  title={issue.fix ? `${issue.fix.token}: ${issue.fix.value}` : undefined}
                  onClick={() => {
                    fix([issue]);
                  }}
                >
                  Fix
                </button>
              ) : (
                <>
                  {issue.line ? (
                    <button
                      type="button"
                      onClick={() => {
                        onOpen(issue);
                      }}
                    >
                      Open in Source
                    </button>
                  ) : null}
                  {onAsk ? (
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => {
                        onAsk(`Fix this readability problem: ${issue.message}`);
                      }}
                    >
                      Ask AI
                    </button>
                  ) : null}
                </>
              )}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * The issues a design had that are gone: fixed when their check still measures a passing value,
 * unmeasured when the check can no longer read it (a token set to `color-mix()`, a size through
 * `var()`), which is not a pass.
 */
export function readabilityOutcome(
  before: readonly ReadabilityIssue[],
  after: Pick<CoreReport, 'issues' | 'checked'>,
): { fixed: ReadabilityIssue[]; unmeasured: ReadabilityIssue[] } {
  const now = new Set(after.issues.map(issueKey));
  const measured = new Set(after.checked);
  const gone = before.filter((issue) => !now.has(issueKey(issue)));
  return {
    fixed: gone.filter((issue) => measured.has(issueKey(issue))),
    unmeasured: gone.filter((issue) => !measured.has(issueKey(issue))),
  };
}

/**
 * What a run did to readability (ADR-040): issues the design had before that are gone, and the
 * ones still there.
 */
export function ReadabilityChanges({
  before,
  after,
  css,
}: {
  before: readonly ReadabilityIssue[];
  after: Pick<CoreReport, 'issues' | 'checked'>;
  /** The design's first stylesheet after the run, for the new contrast ratios. */
  css: string | undefined;
}) {
  const result = (issue: ReadabilityIssue) => {
    const ratio =
      issue.code === 'readability.contrast' && css !== undefined && issue.token && issue.against
        ? tokenContrast(css, issue.token, issue.against)
        : null;
    return ratio === null
      ? `was ${issue.value}, now meets ${issue.target}`
      : `${issue.value} → ${ratio.toFixed(1)}:1`;
  };
  const { fixed, unmeasured } = readabilityOutcome(before, after);
  if (!fixed.length && !unmeasured.length && !after.issues.length) return null;
  return (
    <div className="studio-ai-readability">
      {fixed.length ? (
        <>
          <h4>Readability fixed</h4>
          <ul>
            {fixed.map((issue) => (
              <li key={issueKey(issue)}>
                {issueLabel(issue)}: {result(issue)}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {unmeasured.length ? (
        <>
          <h4>No longer measured</h4>
          <ul>
            {unmeasured.map((issue) => (
              <li key={issueKey(issue)}>
                {issueLabel(issue)}: was {issue.value}; the new value cannot be checked without a
                browser
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {after.issues.length && before.length ? (
        <>
          <h4>Still to fix</h4>
          <ul>
            {after.issues.map((issue) => (
              <li key={issueKey(issue)}>
                {issueLabel(issue)}: {issueDetail(issue)}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}
