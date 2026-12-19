import {
  ACCENTS,
  applyAccent,
  applyFont,
  applyMode,
  applyTheme,
  contrast,
  FONTS,
  readStyle,
  THEMES,
  type FontKey,
  type Mode,
} from './style.js';

export function StylePanel({
  css,
  disabled,
  onChange,
  onOpenSource,
  onReconnect,
}: {
  /** The stylesheet's current text, unapplied edits included. */
  css: string | undefined;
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
      <section aria-labelledby="style-themes">
        <h3 id="style-themes">Theme</h3>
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

      <p className="studio-empty">
        These controls change the variables at the top of the stylesheet. Save to keep them.
      </p>
    </fieldset>
  );
}
