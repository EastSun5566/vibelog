import type { PickedKind } from '@vibelog/core';
import type { CssRule } from './rules.js';
import { knobValue, writeKnob, type DesignKnob } from './style.js';

/** An element the writer picked in the preview, and the rules that style it (ADR-039). */
export interface ElementSelection {
  /** The preview route it is on. */
  route: string;
  /** Its selector path in the page, from the frame. */
  target: string;
  kind: PickedKind;
  label: string;
  text: string;
  /** Null while the frame has not answered; false when the element is no longer on the page. */
  found: boolean | null;
  direct: CssRule[];
  inherited: CssRule[];
}

/** `SCOPE_LIMITS.selectors` in core: the API refuses more. */
const MAX_SCOPE_SELECTORS = 24;

/** The base controls an element follows, by the tokens its rules read. */
const BASE_CONTROLS: { tokens: readonly string[]; label: string; section: string }[] = [
  { tokens: ['--accent'], label: 'Accent color', section: 'style-accent' },
  { tokens: ['--font-body'], label: 'Typeface', section: 'style-font' },
  {
    tokens: ['--background', '--text', '--surface', '--muted'],
    label: 'Look',
    section: 'style-themes',
  },
];

/** Every token the element's rules read, its own rules first. */
export function selectionTokens(selection: ElementSelection): string[] {
  return [...new Set([...selection.direct, ...selection.inherited].flatMap((rule) => rule.tokens))];
}

/** The selectors sent with a scoped AI request: the element's own rules. */
export function scopeSelectors(selection: ElementSelection): string[] {
  return [...new Set(selection.direct.map((rule) => rule.selector))].slice(0, MAX_SCOPE_SELECTORS);
}

const showKnob = (value: number, knob: DesignKnob) => `${String(value)}${knob.unit}`;

function Rules({
  rules,
  onOpenRule,
}: {
  rules: readonly CssRule[];
  onOpenRule: (rule: CssRule) => void;
}) {
  return (
    <ul className="selection-rules">
      {rules.map((rule) => (
        <li key={`${rule.path}:${String(rule.line)}`}>
          <code>{rule.selector}</code>
          {rule.context ? <small>{rule.context}</small> : null}
          <button
            type="button"
            className="selection-open"
            onClick={() => {
              onOpenRule(rule);
            }}
          >
            {rule.path}:{String(rule.line)}
          </button>
        </li>
      ))}
    </ul>
  );
}

/**
 * The picked element at the top of the Style and AI panels. In the Style panel it shows the
 * controls that reach the element: the design's knobs whose token its rules read, the base
 * controls it follows and, folded away, the CSS rules with a link to their line.
 */
export function SelectionCard({
  selection,
  detail,
  css,
  knobs = [],
  disabled = false,
  onClear,
  onKnob,
  onOpenRule,
  onJump,
  onAsk,
}: {
  selection: ElementSelection;
  /** The Style panel shows the controls and rules; the AI panel only the element. */
  detail: boolean;
  /** The main stylesheet, where knobs live. */
  css?: string | undefined;
  knobs?: readonly DesignKnob[];
  disabled?: boolean;
  onClear: () => void;
  onKnob?: (css: string) => void;
  onOpenRule?: (rule: CssRule) => void;
  onJump?: (section: string) => void;
  onAsk?: () => void;
}) {
  const tokens = selectionTokens(selection);
  const reach = knobs.filter((knob) => tokens.includes(knob.token));
  const controls = BASE_CONTROLS.filter((control) =>
    control.tokens.some((token) => tokens.includes(token)),
  );
  return (
    <section className="selection" aria-label="Selected element">
      <div className="selection-head">
        <span>
          Selected: <strong>{selection.label}</strong>
        </span>
        <button
          type="button"
          className="selection-clear"
          aria-label="Clear selection"
          onClick={onClear}
        >
          ×
        </button>
      </div>
      {selection.text ? <p className="selection-text">“{selection.text}”</p> : null}
      {selection.found === false ? (
        <p className="style-note" role="note">
          This element is not on the page any more. Pick it again in the preview.
        </p>
      ) : null}
      {detail && selection.found ? (
        <fieldset className="selection-detail" disabled={disabled}>
          {reach.length && css !== undefined ? (
            <div className="style-knobs">
              {reach.map((knob) => {
                const value = knobValue(css, knob);
                const id = `selection-knob${knob.token}`;
                return value === null ? null : (
                  <div key={knob.token} className="style-knob">
                    <label htmlFor={id}>{knob.label}</label>
                    <input
                      id={id}
                      type="range"
                      min={knob.min}
                      max={knob.max}
                      step={knob.step}
                      value={value}
                      aria-valuetext={showKnob(value, knob)}
                      onChange={(event) => {
                        const next = writeKnob(css, knob, Number(event.target.value));
                        if (next !== css) onKnob?.(next);
                      }}
                    />
                    <output htmlFor={id}>{showKnob(value, knob)}</output>
                  </div>
                );
              })}
            </div>
          ) : null}
          {controls.length && onJump ? (
            <p className="selection-follows">
              Follows{' '}
              {controls.map((control, index) => (
                <span key={control.section}>
                  {index ? ', ' : ''}
                  <button
                    type="button"
                    className="selection-link"
                    onClick={() => {
                      onJump(control.section);
                    }}
                  >
                    {control.label}
                  </button>
                </span>
              ))}
            </p>
          ) : null}
          {selection.direct.length && onOpenRule ? (
            <details className="selection-css">
              <summary>CSS for this element</summary>
              <Rules rules={selection.direct} onOpenRule={onOpenRule} />
            </details>
          ) : (
            <p className="studio-empty">No rule styles this element directly.</p>
          )}
          {onAsk ? (
            <button type="button" onClick={onAsk}>
              Ask AI about this element
            </button>
          ) : null}
        </fieldset>
      ) : null}
    </section>
  );
}
