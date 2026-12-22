import type { FitMeasurement, PostToCheck } from '@vibelog/core';
import { readFrameMessage, routeOf } from './protocol.js';

/**
 * Posts that do not fit the design (ADR-042). The Studio lays a few posts out in a hidden preview
 * frame at a phone's and a desktop's size, measures them, and suggests a fix only after trying it
 * there.
 */

export const SCREENS = {
  phone: { width: 390, height: 844 },
  desktop: { width: 1280, height: 800 },
} as const;
export type Screen = keyof typeof SCREENS;

/** What can be wrong, the most disturbing first: the order suggestions show in. */
export const FIT_CODES = ['page', 'contents', 'table', 'code'] as const;
export type FitCode = (typeof FIT_CODES)[number];

export interface FitProblem {
  code: FitCode;
  screen: Screen;
  post: PostToCheck;
  measured: FitMeasurement;
  /** How bad it is, to compare posts with the same problem. */
  size: number;
}

export interface FitSuggestion {
  problem: FitProblem;
  /** A fix that was measured to work, and the page with it; null when the built-in one does not. */
  fix: { css: string; checked: string; measured: FitMeasurement } | null;
}

/** Wider by less than this is rounding, or a shadow. */
const PAGE_OVER = 4;
/** Share of a phone's screen the contents list may take before the text starts. */
const CONTENTS_SHARE = 0.6;
/** Cut-off code lines: at least this many, and this share of the post's code. */
const CODE_LINES = 3;
const CODE_SHARE = 1 / 3;

/** What is wrong with one post at one screen size. */
export function fitProblems(
  post: PostToCheck,
  screen: Screen,
  measured: FitMeasurement,
): FitProblem[] {
  const problems: FitProblem[] = [];
  const add = (code: FitCode, size: number) => {
    problems.push({ code, screen, post, measured, size });
  };
  const { over, contents, table, code, height } = measured;
  if (over > PAGE_OVER) add('page', over);
  if (contents) {
    const { height: tall, before, sticky } = contents;
    if (screen === 'phone' ? before && tall > height * CONTENTS_SHARE : sticky && tall > height)
      // Both sizes in one scale: the phone's problem hides the text, so it wins over a tie.
      add('contents', tall / height + (screen === 'phone' ? 1 : 0));
  }
  // On a phone every wide table or long line scrolls: that is how they are read there.
  if (screen === 'desktop') {
    if (table) add('table', table.need - table.room);
    if (code.cut >= CODE_LINES && code.cut >= code.lines * CODE_SHARE) add('code', code.cut);
  }
  return problems;
}

/** One problem of each kind, the worst post's, in the order to suggest them. */
export function worstProblems(problems: readonly FitProblem[]): FitProblem[] {
  return FIT_CODES.flatMap((code) => {
    const same = problems.filter((problem) => problem.code === code);
    return same.length
      ? [same.reduce((worst, next) => (next.size > worst.size ? next : worst))]
      : [];
  });
}

/** Fixes written for the platform's own classes, so they work whatever the design's markup is. */
export const FIT_FIXES: Readonly<Partial<Record<FitCode, string>>> = {
  contents: `.vibe-toc { max-height: calc(100vh - 2rem); overflow-y: auto; }
@media (max-width: 768px) {
  .vibe-toc { max-height: 40vh; }
}
`,
  table: `.vibe-post-content table { font-size: 0.85em; }
.vibe-post-content th, .vibe-post-content td { padding: 0.3rem 0.5rem; }
`,
  code: `.vibe-post-content .vibe-code { white-space: pre-wrap; overflow-wrap: anywhere; }
`,
};

/** The stylesheet a fix is added to: the manifest's last one, which wins over those before it. */
export function lastStylesheet(files: Readonly<Record<string, string>>): string | null {
  try {
    const { styles } = JSON.parse(files['manifest.json'] ?? '{}') as { styles?: unknown };
    const last: unknown = Array.isArray(styles) ? styles.at(-1) : undefined;
    return typeof last === 'string' && files[last] !== undefined ? last : null;
  } catch {
    return null;
  }
}

export const withFix = (css: string, fix: string) => `${css.trimEnd()}\n\n${fix}`;

const px = (value: number) => `${Math.round(value).toLocaleString('en-US')}px`;
const named = ({ title }: PostToCheck) => {
  const letters = Array.from(title);
  return `“${letters.length > 60 ? `${letters.slice(0, 59).join('').trimEnd()}…` : title}”`;
};
const places = { phone: 'On phones', desktop: 'On desktop' } as const;

/** The problem in the writer's terms, with what was measured. */
export function fitMessage({ code, screen, post, measured }: FitProblem): string {
  const { over, contents, table, code: lines, height } = measured;
  switch (code) {
    case 'page':
      return `${places[screen]}, ${named(post)} is ${px(over)} wider than the screen, so readers have to scroll sideways.`;
    case 'contents': {
      if (screen === 'desktop')
        return `The contents list of ${named(post)} is taller than the screen, so its end is out of reach while reading.`;
      const share = (contents?.height ?? 0) / height;
      const size =
        share < 1
          ? `${String(Math.round(share * 100))}% of the screen`
          : `${share.toFixed(1)} screens`;
      return `On phones, the contents list of ${named(post)} takes ${size} before the text starts.`;
    }
    case 'table':
      return `On desktop, a table in ${named(post)} needs ${px(table?.need ?? 0)} but has ${px(table?.room ?? 0)}, so readers have to scroll it sideways.`;
    case 'code':
      return `On desktop, ${String(lines.cut)} of ${String(lines.lines)} code lines in ${named(post)} are cut off.`;
  }
}

/** What the fix does to the measured page. */
export function fitOutcome({ code, measured }: FitProblem, after: FitMeasurement): string {
  switch (code) {
    case 'contents':
      return `contents list ${px(measured.contents?.height ?? 0)} → ${px(after.contents?.height ?? 0)} tall`;
    case 'table':
      return 'smaller text and tighter cells, and the table fits';
    case 'code':
      return `${String(after.code.cut)} of ${String(after.code.lines)} code lines cut off`;
    case 'page':
      return 'the page fits the screen';
  }
}

/** The request for the AI when no built-in fix works. It names the page, not the writer's words. */
export function fitPrompt({ code, screen, post, measured }: FitProblem): string {
  const { width } = SCREENS[screen];
  const where = `On a ${String(width)}px wide screen, the post ${post.path}`;
  const { over, widest, contents, table, code: lines } = measured;
  const problem = {
    page: `is ${px(over)} wider than the screen${widest ? `; the element that sticks out the most is ${widest}` : ''}. Make it fit without a sideways scroll.`,
    contents: `has a contents list ${px(contents?.height ?? 0)} tall. Keep it from ${screen === 'phone' ? 'pushing the text down' : 'growing taller than the screen'}.`,
    table: `has a table that needs ${px(table?.need ?? 0)} but gets ${px(table?.room ?? 0)}. Give wide tables more room.`,
    code: `has ${String(lines.cut)} of ${String(lines.lines)} code lines cut off. Make long code lines readable.`,
  }[code];
  return `${where} ${problem} Keep the rest of the look.`;
}

// ---- Suggestions the writer does not want. ----

const storageKey = (blogId: string) => `vibelog:fit-dismissed:${blogId}`;

export function readDismissed(blogId: string): FitCode[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(storageKey(blogId)) ?? '[]');
    return Array.isArray(value) ? FIT_CODES.filter((code) => value.includes(code)) : [];
  } catch {
    return [];
  }
}

export function writeDismissed(blogId: string, codes: readonly FitCode[]): void {
  try {
    if (codes.length) localStorage.setItem(storageKey(blogId), JSON.stringify(codes));
    else localStorage.removeItem(storageKey(blogId));
  } catch {
    // Storage can be off: the suggestion then stays away until the page is reloaded.
  }
}

// ---- Measuring in a hidden frame. ----

/** How long one page may take to load or answer before it is skipped. */
const PAGE_TIMEOUT_MS = 10_000;

interface FitCheck {
  /** Where the hidden frames go. */
  container: HTMLElement;
  previewBase: string;
  sequence: number;
  posts: readonly PostToCheck[];
  /** Checks CSS as the design's policy does; null when it does not pass. */
  checkCss: (css: string) => Promise<string | null>;
  signal: AbortSignal;
}

/** What a post measured at each size; a size the frame never got is absent. */
type Measured = Partial<Record<Screen, FitMeasurement>>;

/** Loads one post in a frame of its own and measures it at both sizes, with `css` on top. */
function measurePost(
  { container, previewBase, sequence, signal }: FitCheck,
  post: PostToCheck,
  css = '',
): Promise<Measured | null> {
  // Stopped while the caller waited for something else: the abort event is already past.
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    const frame = document.createElement('iframe');
    frame.className = 'studio-fit-frame';
    // Tells it apart from the preview, for the browser smoke test.
    frame.name = 'vibelog-fit';
    frame.title = 'Layout check';
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.referrerPolicy = 'no-referrer';
    frame.inert = true;
    frame.setAttribute('aria-hidden', 'true');
    const screens = Object.keys(SCREENS) as Screen[];
    const results: Measured = {};
    let current = 0;
    const finish = (value: Measured | null) => {
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      signal.removeEventListener('abort', onAbort);
      frame.remove();
      resolve(value);
    };
    const onAbort = () => {
      finish(null);
    };
    // What was measured until then still counts.
    const timer = setTimeout(() => {
      finish(results);
    }, PAGE_TIMEOUT_MS);
    const size = () => {
      const { width, height } = SCREENS[screens[current] ?? 'phone'];
      frame.style.width = `${String(width)}px`;
      frame.style.height = `${String(height)}px`;
      return width;
    };
    const measure = () => {
      const width = size();
      frame.contentWindow?.postMessage({ type: 'vibe:measure', id: current, width }, '*');
    };
    const onMessage = (event: MessageEvent) => {
      const message = readFrameMessage(event, frame.contentWindow);
      if (message?.type === 'vibe:page') {
        // Not the page asked for: the session moved on, or the post is gone.
        if (message.sequence !== sequence || routeOf(message.path) !== post.path) {
          finish(null);
          return;
        }
        if (css) frame.contentWindow?.postMessage({ type: 'vibe:style-draft', css }, '*');
        measure();
      } else if (
        (message?.type === 'vibe:measured' || message?.type === 'vibe:unmeasured') &&
        message.id === current
      ) {
        if (message.type === 'vibe:measured') {
          const { type: _type, id: _id, ...measured } = message;
          results[screens[current] ?? 'phone'] = measured;
        }
        current += 1;
        if (current < screens.length) measure();
        else finish(results);
      }
    };
    window.addEventListener('message', onMessage);
    signal.addEventListener('abort', onAbort);
    size();
    frame.src = `${previewBase}/${String(sequence)}${post.path}`;
    container.append(frame);
  });
}

const problemsAt = (post: PostToCheck, measured: Measured) =>
  (Object.keys(SCREENS) as Screen[]).flatMap((screen) => {
    const at = measured[screen];
    return at ? fitProblems(post, screen, at) : [];
  });

/**
 * Whether a fix worked, from the page measured with it at both sizes: the problem is gone, the
 * page does not scroll sideways, and nothing is wrong that was not before.
 */
export function fixWorked(
  problem: FitProblem,
  found: readonly FitProblem[],
  after: Measured | null,
): boolean {
  if (!after?.phone || !after.desktop) return false;
  const before = found.filter(({ post }) => post === problem.post).map(({ code }) => code);
  return problemsAt(problem.post, after).every(
    ({ code }) => code !== problem.code && code !== 'page' && before.includes(code),
  );
}

/**
 * Measures the posts one after another and returns what to suggest, or null when it was stopped.
 * A fix is part of a suggestion only when it was measured to work.
 */
export async function checkFit(check: FitCheck): Promise<FitSuggestion[] | null> {
  const found: FitProblem[] = [];
  for (const post of check.posts) {
    if (check.signal.aborted) return null;
    const measured = await measurePost(check, post);
    if (measured) found.push(...problemsAt(post, measured));
  }
  const suggestions: FitSuggestion[] = [];
  for (const problem of worstProblems(found)) {
    if (check.signal.aborted) return null;
    const css = FIT_FIXES[problem.code];
    const checked = css ? await check.checkCss(css).catch(() => null) : null;
    let fix: FitSuggestion['fix'] = null;
    if (css && checked) {
      const after = await measurePost(check, problem.post, checked);
      const measured = after?.[problem.screen];
      if (measured && fixWorked(problem, found, after)) fix = { css, checked, measured };
    }
    suggestions.push({ problem, fix });
  }
  return check.signal.aborted ? null : suggestions;
}
