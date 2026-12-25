import { useCallback, useEffect, useRef, useState } from 'react';
import {
  plainText,
  readBackgrounds,
  readPage,
  readPicture,
  referenceLook,
  type PageColors,
  type Pixels,
} from './reference.js';
import { writeStyle } from './style.js';

/** A picture that was read, and the colors chosen from it. */
interface Read {
  pixels: Pixels;
  backgrounds: string[];
  page: PageColors;
  /** The design's link color when the picture was read: kept when the picture shows none. */
  current: string;
  text: string;
  accent: string;
}

function readOn(pixels: Pixels, backgrounds: string[], background: string, current: string): Read {
  const page = readPage(pixels, background);
  return {
    pixels,
    backgrounds,
    page,
    current,
    text: page.text ?? plainText(background),
    accent: page.accents[0] ?? current,
  };
}

function Swatches({
  label,
  colors,
  value,
  onPick,
}: {
  label: string;
  colors: readonly string[];
  value: string;
  onPick: (color: string) => void;
}) {
  return (
    <fieldset className="reference-row">
      <legend>{label}</legend>
      {[...new Set(colors)].map((color) => (
        <label key={color} className="reference-swatch" title={color} style={{ background: color }}>
          <input
            type="radio"
            name={`reference-${label}`}
            aria-label={`${label} ${color}`}
            checked={color === value}
            onChange={() => {
              onPick(color);
            }}
          />
        </label>
      ))}
    </fieldset>
  );
}

/**
 * Colors from a picture of a site the writer likes (ADR-043). The picture stays in the browser;
 * its colors show here first, and only "Use these colors" edits the design.
 */
export function ReferenceCard({
  css,
  accent,
  active,
  onApply,
  onOpen,
}: {
  css: string;
  /** The design's link color. */
  accent: string;
  /** Whether a picture pasted anywhere is for this section. */
  active: boolean;
  onApply: (css: string) => void;
  /** A picture came: show the section. */
  onOpen: () => void;
}) {
  const [read, setRead] = useState<Read | null>(null);
  const [message, setMessage] = useState('');
  const [over, setOver] = useState(false);
  const latest = useRef(0);
  const accentRef = useRef(accent);
  accentRef.current = accent;

  const open = useCallback(
    async (file: Blob) => {
      const turn = (latest.current += 1);
      setMessage('Reading…');
      onOpen();
      const result = await readPicture(file);
      // Another picture came, or this one was cleared, while it was decoded.
      if (turn !== latest.current) return;
      if ('problem' in result) {
        setMessage(result.problem);
        return;
      }
      const backgrounds = readBackgrounds(result.pixels);
      const [background] = backgrounds;
      if (background === undefined) {
        setMessage(
          'No clear background color was found. A screenshot of a page works better than a photo.',
        );
        return;
      }
      const next = readOn(result.pixels, backgrounds, background, accentRef.current);
      setRead(next);
      setMessage(
        next.page.accents.length
          ? 'Colors found.'
          : 'No link color was found, so the current one is kept. A PNG that shows a link works best.',
      );
    },
    [onOpen],
  );

  useEffect(() => {
    if (!active) return undefined;
    const paste = (event: ClipboardEvent) => {
      const file = [...(event.clipboardData?.files ?? [])].find(({ type }) =>
        type.startsWith('image/'),
      );
      if (!file) return;
      event.preventDefault();
      void open(file);
    };
    document.addEventListener('paste', paste);
    return () => {
      document.removeEventListener('paste', paste);
    };
  }, [active, open]);

  const look = read
    ? referenceLook({
        background: read.page.background,
        surface: read.page.surface,
        text: read.text,
        accent: read.accent,
      })
    : null;
  const changed = (name: string, from: string, to: string | undefined) =>
    to !== undefined && to !== from.toLowerCase()
      ? [`${name} changed from ${from} to ${to}, so they can be read.`]
      : [];
  const next = look ? writeStyle(css, look) : css;

  return (
    <section
      className="reference"
      aria-labelledby="style-reference"
      data-over={over || undefined}
      onDragOver={(event) => {
        if (!active || !event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => {
        setOver(false);
      }}
      onDrop={(event) => {
        setOver(false);
        const [file] = event.dataTransfer.files;
        if (!file) return;
        event.preventDefault();
        if (active) void open(file);
      }}
    >
      <h3 id="style-reference">Colors from a screenshot</h3>
      <p>
        Paste, drop or choose a picture of a site you like. It is read in your browser and never
        uploaded. Only its colors are used, not the layout, typeface or pictures.
      </p>
      {read && look ? (
        <>
          <div
            className="reference-sample"
            aria-hidden="true"
            style={{
              background: look['--background'],
              color: look['--text'],
              borderColor: look['--border'],
            }}
          >
            <strong>Post title</strong>
            <span style={{ color: look['--muted'] }}>June 1</span>
            <span>
              Some text and <u style={{ color: look['--accent'] }}>a link</u>.
            </span>
            <code style={{ background: look['--surface'] }}>code</code>
          </div>
          <Swatches
            label="Background"
            colors={read.backgrounds}
            value={read.page.background}
            onPick={(background) => {
              setRead(readOn(read.pixels, read.backgrounds, background, read.current));
            }}
          />
          <Swatches
            label="Text"
            colors={[read.page.text ?? read.text, plainText(read.page.background)]}
            value={read.text}
            onPick={(text) => {
              setRead({ ...read, text });
            }}
          />
          <Swatches
            label="Links"
            colors={[...read.page.accents, read.current]}
            value={read.accent}
            onPick={(link) => {
              setRead({ ...read, accent: link });
            }}
          />
          {[
            ...changed('Text and titles', read.text, look['--text']),
            ...changed('Links', read.accent, look['--accent']),
          ].map((line) => (
            <p key={line} className="reference-note">
              {line}
            </p>
          ))}
        </>
      ) : null}
      <p className="reference-status" role="status">
        {message}
      </p>
      <div className="style-actions">
        {read ? (
          <>
            <button
              type="button"
              className="primary"
              disabled={next === css}
              onClick={() => {
                onApply(next);
              }}
            >
              {next === css ? 'In use' : 'Use these colors'}
            </button>
            <button
              type="button"
              onClick={() => {
                latest.current += 1;
                setRead(null);
                setMessage('');
              }}
            >
              Clear
            </button>
          </>
        ) : null}
        <label className="reference-file">
          <input
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            onChange={(event) => {
              const [file] = event.target.files ?? [];
              // The same file can be chosen again.
              event.target.value = '';
              if (file) void open(file);
            }}
          />
          {read ? 'Another picture' : 'Choose picture'}
        </label>
      </div>
    </section>
  );
}
