import { fitMessage, fitOutcome, type FitSuggestion } from './fit.js';

/**
 * One suggestion above the preview: a post that does not fit the design (ADR-042). Previewing a
 * fix edits nothing; keeping it makes an ordinary edit. It never takes the focus.
 */
export function FitBar({
  suggestion,
  total,
  previewing,
  disabled,
  onPreview,
  onKeep,
  onDiscard,
  onAsk,
  onShow,
  onDismiss,
}: {
  suggestion: FitSuggestion;
  /** How many suggestions there are; this is the first. */
  total: number;
  /** The fix shows over the design. */
  previewing: boolean;
  disabled: boolean;
  onPreview: () => void;
  onKeep: () => void;
  onDiscard: () => void;
  /** Puts the problem in the AI panel; absent when the AI is off. */
  onAsk?: () => void;
  onShow: () => void;
  onDismiss: () => void;
}) {
  const { problem, fix } = suggestion;
  return (
    <section
      className="studio-fit"
      aria-label="Suggestion"
      data-code={problem.code}
      data-previewing={previewing || undefined}
    >
      <p role="status">
        {previewing && fix ? (
          <>
            <strong>Previewing a fix:</strong> {fitOutcome(problem, fix.measured)}. Nothing is
            changed yet.
          </>
        ) : (
          fitMessage(problem)
        )}
      </p>
      <span className="studio-fit-actions">
        {previewing ? (
          <>
            <button type="button" className="primary" disabled={disabled} onClick={onKeep}>
              Keep
            </button>
            <button type="button" onClick={onDiscard}>
              Discard
            </button>
          </>
        ) : (
          <>
            {total > 1 ? <small>1 of {String(total)}</small> : null}
            {fix ? (
              <button type="button" disabled={disabled} onClick={onPreview}>
                Preview a fix
              </button>
            ) : (
              <>
                <button type="button" onClick={onShow}>
                  Show me
                </button>
                {onAsk ? (
                  <button type="button" disabled={disabled} onClick={onAsk}>
                    Ask AI
                  </button>
                ) : null}
              </>
            )}
            <button type="button" onClick={onDismiss}>
              Not now
            </button>
          </>
        )}
      </span>
    </section>
  );
}
