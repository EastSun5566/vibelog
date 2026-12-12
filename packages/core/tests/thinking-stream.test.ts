import type { AssistantMessageEvent } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createThinkingStream, type ThinkingProgress } from '../src/agent/thinking-stream.js';

// Only the fields the stream reads; the rest of a real event does not matter here.
const event = (value: Record<string, unknown>) => value as unknown as AssistantMessageEvent;
const delta = (text: string) => event({ type: 'thinking_delta', contentIndex: 0, delta: text });

describe('thinking stream', () => {
  let clock = 0;
  let sent: ThinkingProgress[];
  let stream: ReturnType<typeof createThinkingStream>;
  beforeEach(() => {
    vi.useFakeTimers();
    clock = 1000;
    sent = [];
    stream = createThinkingStream({
      emit: (progress) => sent.push(progress),
      now: () => clock,
      intervalMs: 1000,
    });
  });
  afterEach(() => {
    stream.dispose();
    vi.useRealTimers();
  });

  it('reports the first reasoning at once, then at most once per interval', () => {
    stream.update(event({ type: 'thinking_start', contentIndex: 0 }));
    clock += 300;
    stream.update(delta('The writer wants '));
    expect(sent).toEqual([
      { type: 'assistant.thinking', elapsedMs: 300, chars: 17, excerpt: 'The writer wants' },
    ]);
    clock += 200;
    stream.update(delta('a calm look.'));
    stream.update(delta(' Serif headings.'));
    expect(sent).toHaveLength(1);
    clock += 800;
    vi.advanceTimersByTime(1000);
    expect(sent[1]).toEqual({
      type: 'assistant.thinking',
      elapsedMs: 1300,
      chars: 45,
      excerpt: 'The writer wants a calm look. Serif headings.',
    });
  });

  it('sends a short excerpt that starts at a word', () => {
    stream.update(delta(`${'word '.repeat(100)}last`));
    const [progress] = sent;
    expect(progress?.excerpt.length).toBeLessThanOrEqual(200);
    expect(progress?.excerpt).toMatch(/^word .* last$/u);
  });

  it('stops reporting once the model writes, and keeps to its limit', () => {
    stream.update(delta('Thinking'));
    stream.update(delta(' more'));
    stream.update(event({ type: 'text_delta', contentIndex: 1, delta: 'Changing' }));
    vi.advanceTimersByTime(5000);
    expect(sent).toHaveLength(1);

    const limited: ThinkingProgress[] = [];
    const few = createThinkingStream({ emit: (item) => limited.push(item), maxEvents: 2 });
    for (let index = 0; index < 5; index += 1) {
      few.update(delta(`step ${String(index)} `));
      vi.advanceTimersByTime(1000);
    }
    few.dispose();
    expect(limited).toHaveLength(2);
  });

  it('waits for reasoning with words in it', () => {
    stream.update(delta('\n\n'));
    expect(sent).toEqual([]);
    stream.update(delta('Plan'));
    expect(sent).toMatchObject([{ chars: 6, excerpt: 'Plan' }]);
  });
});
