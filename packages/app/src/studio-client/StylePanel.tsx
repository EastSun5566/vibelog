import { ReferenceCard } from './ReferenceCard.js';
import {
  ACCENTS,
  applyAccent,
  applyDefaultLook,
  applyDirection,
  applyFont,
  applyMode,
  applyTheme,
  blogDirections,
  contrast,
  FONTS,
  hasDirection,
  hasLook,
  knobValue,
  readStyle,
  rollAccent,
  rollFont,
  rollTheme,
  shuffleAll,
  THEMES,
  writeKnob,
  type BlogDna,
  type DesignKnob,
  type FontKey,
  type Mode,
} from './style.js';

/** The directions offered when the blog's notes are not read yet: the default look first. */
const DEFAULT_DNA: BlogDna = { basis: 'default', theme: 'classic', contentWidth: null, notes: [] };

function Die({ label, onRoll }: { label: string; onRoll: () => void }) {
  return (
    <button type="button" className="style-die" aria-label={label} title={label} onClick={onRoll}>
      <span aria-hidden="true">🎲</span>
    </button>
  );
}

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
  /** The look the blog's notes suggest (ADR-036), and the directions beside it (ADR-037). */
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
  const style = css === undefined ? null : readStyle(css);
  if (css === undefined || !style)
    return (
      <div className="studio-style">
        <p className="studio-empty">
          This design does not use the standard color and font variables, so the quick style
          controls are off.{' '}
          {onReconnect
            ? 'The AI can bring them back without changing the look.'
            : 'Change it in Source.'}
        </p>
        <div className="studio-style-actions">
          {onReconnect ? (
            <button type="button" onClick={onReconnect}>
              Reconnect with AI
            </button>
          ) : null}
          <button type="button" onClick={onOpenSource}>
            Open Source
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
      <div className="style-shuffle">
        <button
          type="button"
          onClick={() => {
            set(shuffleAll(css));
          }}
        >
          <span aria-hidden="true">🎲</span> Shuffle all
        </button>
        <span>A random theme, accent and typeface that stay readable.</span>
      </div>

      <section className="style-dna" aria-labelledby="style-dna">
        <h3 id="style-dna">Starting directions</h3>
        {dna?.notes.length ? (
          <ul>
            {dna.notes.map((note) => (
              <li key={note.saw}>
                <strong>{note.saw}</strong>: {note.chose}
              </li>
            ))}
          </ul>
        ) : null}
        <div className="style-directions">
          {blogDirections(dna ?? DEFAULT_DNA).map((direction) => (
            <button
              key={direction.key}
              type="button"
              aria-pressed={hasDirection(style, direction)}
              onClick={() => {
                set(applyDirection(css, direction));
              }}
            >
              <strong>{direction.label}</strong>
              <span>
                {direction.traits.join(', ')}
                {direction.suggested && dna?.notes.length ? ' · Suggested' : ''}
              </span>
            </button>
          ))}
        </div>
        <div className="style-dna-actions">
          <button
            type="button"
            aria-pressed={hasLook(style)}
            onClick={() => {
              set(applyDefaultLook(css));
            }}
          >
            Default look
          </button>
        </div>
      </section>

      <ReferenceCard css={css} accent={style.accent} active={active && !disabled} onApply={set} />

      <section aria-labelledby="style-themes">
        <div className="style-heading">
          <h3 id="style-themes">Theme</h3>
          <Die
            label="Random theme"
            onRoll={() => {
              set(rollTheme(css));
            }}
          />
        </div>
        <div className="style-themes">
          {THEMES.map((theme) => (
            <button
              key={theme.key}
              type="button"
              className="style-theme"
              aria-pressed={style.theme === theme.key}
              onClick={() => {
                set(applyTheme(css, theme));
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
            </button>
          ))}
        </div>
      </section>

      <section aria-labelledby="style-accent">
        <div className="style-heading">
          <h3 id="style-accent">Accent color</h3>
          <Die
            label="Random accent color"
            onRoll={() => {
              set(rollAccent(css));
            }}
          />
        </div>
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
        <div className="style-heading">
          <h3 id="style-font">Typeface</h3>
          <Die
            label="Random typeface"
            onRoll={() => {
              set(rollFont(css));
            }}
          />
        </div>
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
                      Open Source to fix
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

      <p className="studio-empty">
        These controls change the variables at the top of the stylesheet. Save to keep them.
      </p>
    </fieldset>
  );
}
