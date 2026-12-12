import type { AssistantMessageEvent } from '@earendil-works/pi-ai';

/** What the model is thinking before it answers: how long, how much, and its last words. */
export interface ThinkingProgress {
  type: 'assistant.thinking';
  /** Milliseconds since the model started thinking in this call. */
  elapsedMs: number;
  /** Characters of reasoning so far in this call. */
  chars: number;
  /** The end of the reasoning so far, at most `EXCERPT_CHARS` long and starting at a word. */
  excerpt: string;
}

const EXCERPT_CHARS = 200;

export interface ThinkingStreamOptions {
  emit: (progress: ThinkingProgress) => void;
  /** Least time between two updates. */
  intervalMs?: number;
  /** Most updates per model call: reasoning is long and every update is stored. */
  maxEvents?: number;
  now?: () => number;
}

/** The end of `text`, whitespace collapsed, starting at a word unless one word is all there is. */
function excerptOf(text: string): string {
  const flat = text.replaceAll(/\s+/gu, ' ').trim();
  if (flat.length <= EXCERPT_CHARS) return flat;
  const cut = flat.length - EXCERPT_CHARS;
  const tail = flat.slice(cut);
  if (flat[cut - 1] === ' ') return tail;
  const space = tail.indexOf(' ');
  return space >= 0 && space < tail.length - 1 ? tail.slice(space + 1) : tail;
}

/**
 * Reasoning models can think for a minute before they write anything (ADR-032). The model's
 * reasoning arrives as `thinking_delta` events; this turns one call's reasoning into progress
 * updates, the first at once and then at most one per interval, so the Studio can show that the
 * model is working. Only a short excerpt is sent: the reasoning itself is not kept.
 */
export function createThinkingStream(options: ThinkingStreamOptions) {
  const intervalMs = options.intervalMs ?? 1000;
  const maxEvents = options.maxEvents ?? 300;
  const now = options.now ?? Date.now;
  let startedAt: number | null = null;
  let chars = 0;
  let tail = '';
  let events = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const send = () => {
    clearTimeout(timer);
    timer = undefined;
    if (startedAt === null || events >= maxEvents || !tail.trim()) return;
    events += 1;
    options.emit({
      type: 'assistant.thinking',
      elapsedMs: now() - startedAt,
      chars,
      excerpt: excerptOf(tail),
    });
  };
  const stop = () => {
    clearTimeout(timer);
    timer = undefined;
  };

  return {
    /** Takes one event of the model's stream. */
    update(event: AssistantMessageEvent) {
      if (event.type === 'thinking_start') {
        startedAt ??= now();
        return;
      }
      if (event.type !== 'thinking_delta') {
        // The model writes text or a tool call now: what it thought is no longer news.
        if (event.type !== 'start' && event.type !== 'thinking_end') stop();
        return;
      }
      startedAt ??= now();
      chars += event.delta.length;
      tail = (tail + event.delta).slice(-EXCERPT_CHARS * 2);
      if (events === 0 && timer === undefined) send();
      else timer ??= setTimeout(send, intervalMs);
    },
    /** Stops a pending update; the call has ended. */
    dispose: stop,
  };
}
