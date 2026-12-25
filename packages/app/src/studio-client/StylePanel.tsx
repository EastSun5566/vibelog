import { useCallback, useState } from 'react';
import { ReferenceCard } from './ReferenceCard.js';
import {
  ACCENTS,
  applyAccent,
  applyFont,
  applyMode,
  applySuggested,
  applyTheme,
  contrast,
  FONTS,
  knobValue,
  readStyle,
  shuffle,
  THEMES,
  writeKnob,
  type BlogDna,
  type DesignKnob,
  type FontKey,
  type Mode,
} from './style.js';

/** A knob's position as the writer reads it, e.g. "2.4rem" or "1.6". */
const showKnob = (value: number, knob: DesignKnob) => `${String(value)}${knob.unit}`;

export function StylePanel({
  css,
  dna,
  knobs = [],
  active,
  disabled,
  onChange,
  onOpenSource,
  onReconnect,
}: {
  /** The stylesheet's current text, unapplied edits included. */
  css: string | undefined;
  /** The look the blog's notes suggest (ADR-036). */
  dna?: BlogDna | undefined;
  /** Sliders the design's manifest declares (ADR-038). */
  knobs?: readonly DesignKnob[];
  /** The panel shows: a picture pasted anywhere is for it (ADR-043). */
  active: boolean;
  disabled: boolean;
  onChange: (css: string) => void;
  onOpenSource: () => void;
  /** Asks the AI to bring the variables back; absent when the AI is off. */
  onReconnect?: () => void;
}) {
  const [more, setMore] = useState(false);
  // A pasted picture's colors must show, also when the section was closed.
  const showMore = useCallback(() => {
    setMore(true);
  }, []);
  const style = css === undefined ? null : readStyle(css);
  if (css === undefined || !style)
    return (
      <div className="studio-style">
        <p className="studio-empty">
          This design does not use the standard color and font variables, so the quick style
          controls are off.{' '}
          {onReconnect
            ? 'The AI can bring them back without changing the look.'
            : 'Change it in Advanced.'}
        </p>
        <div className="studio-style-actions">
          {onReconnect ? (
            <button type="button" onClick={onReconnect}>
              Reconnect with AI
            </button>
          ) : null}
          <button type="button" onClick={onOpenSource}>
            Open the code
          </button>
        </div>
      </div>
    );

  const set = (next: string) => {
    if (next !== css) onChange(next);
  };
  const background = style.values['--background'] ?? '';
  const ratio = contrast(style.accent, background);

  return (
    <fieldset className="studio-style" disabled={disabled}>
      <section aria-labelledby="style-themes">
        <div className="style-heading">
          <h3 id="style-themes">Look</h3>
          <button
            type="button"
            title="A random look, color and typeface that stay readable"
            onClick={() => {
              set(shuffle(css));
            }}
          >
            <span aria-hidden="true">🎲</span> Shuffle
          </button>
        </div>
        <div className="style-themes">
          {THEMES.map((theme) => {
            const suggested = dna?.notes.length ? dna.theme === theme.key : false;
            return (
              <button
                key={theme.key}
                type="button"
                className="style-theme"
                aria-pressed={style.theme === theme.key}
                onClick={() => {
                  set(suggested && dna ? applySuggested(css, dna) : applyTheme(css, theme));
                }}
                style={{
                  background: theme.values['--background'],
                  color: theme.values['--text'],
                  fontFamily: theme.values['--font-body'],
                }}
              >
                <span
                  className="style-theme-accent"
                  style={{ background: theme.values['--accent'] }}
                />
                {theme.label}
                {suggested ? <small>Suggested</small> : null}
              </button>
            );
          })}
        </div>
      </section>

      <section aria-labelledby="style-accent">
        <h3 id="style-accent">Accent color</h3>
        <div className="style-swatches">
          {ACCENTS.map((accent) => (
            <button
              key={accent.value}
              type="button"
              className="style-swatch"
              aria-label={accent.name}
              title={accent.name}
              aria-pressed={style.accent.toLowerCase() === accent.value}
              style={{ background: accent.value }}
              onClick={() => {
                set(applyAccent(css, accent.value));
              }}
            />
          ))}
          <label className="style-custom-color">
            <input
              type="color"
              value={/^#[0-9a-f]{6}$/iu.test(style.accent) ? style.accent : '#000000'}
              onChange={(event) => {
                set(applyAccent(css, event.target.value));
              }}
            />
            Custom
          </label>
        </div>
        {ratio !== null && ratio < 3 ? (
          <p className="style-note" role="note">
            This color is hard to read on the page background. Links may be hard to see.
          </p>
        ) : null}
      </section>

      <section aria-labelledby="style-font">
        <h3 id="style-font">Typeface</h3>
        <div className="style-segmented" role="group" aria-labelledby="style-font">
          {(Object.keys(FONTS) as FontKey[]).map((font) => (
            <button
              key={font}
              type="button"
              aria-pressed={style.font === font}
              style={{ fontFamily: FONTS[font].stack }}
              onClick={() => {
                set(applyFont(css, font));
              }}
            >
              {FONTS[font].label}
            </button>
          ))}
        </div>
      </section>

      <section aria-labelledby="style-mode">
        <h3 id="style-mode">Background</h3>
        <div className="style-segmented" role="group" aria-labelledby="style-mode">
          {(['light', 'dark'] as Mode[]).map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={style.mode === mode}
              onClick={() => {
                set(applyMode(css, mode));
              }}
            >
              {mode === 'light' ? 'Light' : 'Dark'}
            </button>
          ))}
        </div>
      </section>

      <details
        className="style-more"
        open={more}
        onToggle={(event) => {
          setMore(event.currentTarget.open);
        }}
      >
        <summary
          onClick={(event) => {
            // The state decides, so a picture pasted right after a click still opens it.
            event.preventDefault();
            setMore((open) => !open);
          }}
        >
          More
        </summary>
        {knobs.length ? (
          <section aria-labelledby="style-knobs">
            <h3 id="style-knobs">Adjust</h3>
            <div className="style-knobs">
              {knobs.map((knob) => {
                const value = knobValue(css, knob);
                const id = `style-knob${knob.token}`;
                return (
                  <div key={knob.token} className="style-knob">
                    <label htmlFor={id}>{knob.label}</label>
                    <input
                      id={id}
                      type="range"
                      min={knob.min}
                      max={knob.max}
                      step={knob.step}
                      value={value ?? knob.min}
                      disabled={value === null}
                      aria-valuetext={value === null ? undefined : showKnob(value, knob)}
                      onChange={(event) => {
                        set(writeKnob(css, knob, Number(event.target.value)));
                      }}
                    />
                    {value === null ? (
                      <button type="button" className="style-knob-fix" onClick={onOpenSource}>
                        Open the code to fix
                      </button>
                    ) : (
                      <output htmlFor={id}>{showKnob(value, knob)}</output>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        ) : null}

        <ReferenceCard
          css={css}
          accent={style.accent}
          active={active && !disabled}
          onApply={set}
          onOpen={showMore}
        />
      </details>
    </fieldset>
  );
}
