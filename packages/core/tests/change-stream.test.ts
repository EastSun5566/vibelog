import {
  ToolCallArgumentsStream,
  type AssistantMessage,
  type AssistantMessageEvent,
  type ToolCall,
} from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createChangeStream,
  type ChangePiece,
  type FileDelta,
} from '../src/agent/change-stream.js';

const message = (call: ToolCall): AssistantMessage => ({
  role: 'assistant',
  content: [call],
  api: 'test',
  provider: 'test',
  model: 'test',
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: 'toolUse',
  timestamp: 0,
});

/** The events a provider sends while a model writes one tool call, `size` characters at a time. */
function* streamCall(name: string, args: ToolCall['arguments'], size: number) {
  const json = JSON.stringify(args);
  const parser = new ToolCallArgumentsStream();
  const call: ToolCall = { type: 'toolCall', id: 'call-1', name, arguments: {} };
  for (let at = 0; at < json.length; at += size) {
    call.arguments = parser.append(json.slice(at, at + size));
    yield {
      type: 'toolcall_delta',
      contentIndex: 0,
      delta: json.slice(at, at + size),
      partial: message({ ...call }),
    } satisfies AssistantMessageEvent;
  }
  const done: ToolCall = { ...call, arguments: args };
  yield {
    type: 'toolcall_end',
    contentIndex: 0,
    toolCall: done,
    partial: message(done),
  } satisfies AssistantMessageEvent;
}

/** What a client following the deltas has, by `change:field`. */
const replay = (deltas: FileDelta[]) => {
  const values = new Map<string, string>();
  for (const piece of pieces(deltas)) {
    const key = `${String(piece.change)}:${piece.field}`;
    values.set(key, (values.get(key) ?? '').slice(0, piece.offset) + piece.text);
  }
  return Object.fromEntries(values);
};
const pieces = (deltas: FileDelta[]): ChangePiece[] => deltas.flatMap((delta) => delta.pieces);

describe('streaming file changes', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends a file while the model writes it, after its path is complete', () => {
    const deltas: FileDelta[] = [];
    const stream = createChangeStream({ emit: (delta) => deltas.push(delta), intervalMs: 10 });
    const content = ':root {\n  --accent: #b91c1c;\n}\nbody { margin: 0; }\n';
    const events = [
      ...streamCall(
        'apply_changes',
        { expectedSequence: 0, changes: [{ type: 'write', path: 'styles/theme.css', content }] },
        6,
      ),
    ];
    const end = events.pop();
    for (const event of events) {
      stream.update(event);
      vi.advanceTimersByTime(5);
    }
    // Text arrived before the call was finished, in more than one piece.
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.every((delta) => delta.toolCallId === 'call-1')).toBe(true);
    expect(
      pieces(deltas).every((piece) => piece.path === 'styles/theme.css' && piece.op === 'write'),
    ).toBe(true);
    expect(content.startsWith(replay(deltas)['0:content'] ?? '-')).toBe(true);
    if (end) stream.update(end);
    expect(replay(deltas)).toEqual({ '0:content': content });
  });

  it('sends both sides of a replace and skips deletes and other tools', () => {
    const deltas: FileDelta[] = [];
    const stream = createChangeStream({ emit: (delta) => deltas.push(delta), intervalMs: 10 });
    for (const event of streamCall('list_files', { content: 'ignored' }, 4)) stream.update(event);
    for (const event of streamCall(
      'apply_changes',
      {
        expectedSequence: 2,
        changes: [
          { type: 'delete', path: 'old.css' },
          {
            type: 'replace',
            path: 'layouts/base.liquid',
            oldText: '<main>',
            newText: '<main id="top">',
          },
        ],
      },
      5,
    )) {
      stream.update(event);
      vi.advanceTimersByTime(5);
    }
    expect(new Set(pieces(deltas).map((piece) => piece.path))).toEqual(
      new Set(['layouts/base.liquid']),
    );
    expect(replay(deltas)).toEqual({ '1:oldText': '<main>', '1:newText': '<main id="top">' });
  });

  it('corrects text the client already has when the parsed value changes', () => {
    const deltas: FileDelta[] = [];
    const stream = createChangeStream({ emit: (delta) => deltas.push(delta), intervalMs: 10 });
    const at = (content: string, ended = false): AssistantMessageEvent => {
      const call: ToolCall = {
        type: 'toolCall',
        id: 'call-2',
        name: 'apply_changes',
        arguments: { changes: [{ type: 'write', path: 'a.css', content }] },
      };
      return ended
        ? { type: 'toolcall_end', contentIndex: 0, toolCall: call, partial: message(call) }
        : { type: 'toolcall_delta', contentIndex: 0, delta: '', partial: message(call) };
    };
    stream.update(at('a { color: re'));
    vi.advanceTimersByTime(10);
    stream.update(at('a { color: blue; }', true));
    expect(deltas.at(-1)?.pieces).toEqual([
      expect.objectContaining({ offset: 'a { color: '.length, text: 'blue; }' }),
    ]);
    expect(replay(deltas)).toEqual({ '0:content': 'a { color: blue; }' });
  });

  it('sends the changes that grew together as one event', () => {
    const deltas: FileDelta[] = [];
    const stream = createChangeStream({ emit: (delta) => deltas.push(delta), intervalMs: 10 });
    for (const event of streamCall(
      'apply_changes',
      {
        changes: [
          { type: 'write', path: 'a.css', content: 'a {}' },
          { type: 'write', path: 'b.css', content: 'b {}' },
        ],
      },
      4,
    )) {
      if (event.type === 'toolcall_end') vi.advanceTimersByTime(10);
      stream.update(event);
    }
    expect(deltas).toHaveLength(1);
    expect(pieces(deltas).map((piece) => piece.path)).toEqual(['a.css', 'b.css']);
  });

  it('sends nothing for a change that arrives whole when the call ends', () => {
    // Some providers send nested arguments in one piece at the end (ADR-030): showing them then
    // would only delay the preview.
    const deltas: FileDelta[] = [];
    const stream = createChangeStream({ emit: (delta) => deltas.push(delta), intervalMs: 10 });
    const call: ToolCall = { type: 'toolCall', id: 'call-3', name: 'apply_changes', arguments: {} };
    stream.update({ type: 'toolcall_delta', contentIndex: 0, delta: '', partial: message(call) });
    const done: ToolCall = {
      ...call,
      arguments: { changes: [{ type: 'write', path: 'theme.css', content: 'body {}' }] },
    };
    stream.update({
      type: 'toolcall_end',
      contentIndex: 0,
      toolCall: done,
      partial: message(done),
    });
    stream.flush();
    vi.advanceTimersByTime(50);
    expect(deltas).toEqual([]);
    // Or in one last delta, with the stream ending before the next send.
    const whole: ToolCall = {
      ...done,
      arguments: {
        changes: [
          { content: 'a {}', path: 'a.css', type: 'write' },
          { content: 'b {}', path: 'b.css', type: 'write' },
        ],
      },
    };
    stream.update({ type: 'toolcall_delta', contentIndex: 0, delta: '', partial: message(whole) });
    stream.flush();
    vi.advanceTimersByTime(500);
    expect(deltas).toEqual([]);
  });

  it('stops after its event budget', () => {
    const deltas: FileDelta[] = [];
    const stream = createChangeStream({
      emit: (delta) => deltas.push(delta),
      intervalMs: 1,
      maxEvents: 3,
    });
    for (const event of streamCall(
      'apply_changes',
      { changes: [{ type: 'write', path: 'big.css', content: 'x'.repeat(200) }] },
      4,
    )) {
      stream.update(event);
      vi.advanceTimersByTime(2);
    }
    expect(deltas).toHaveLength(3);
  });
  it('reads the text form of apply_changes as the model writes it', () => {
    const deltas: FileDelta[] = [];
    const stream = createChangeStream({ emit: (delta) => deltas.push(delta), intervalMs: 10 });
    const css = ':root {\n  --accent: #b91c1c;\n}\n';
    const patch = `*** write styles/theme.css\n${css}*** replace layouts/base.liquid\n*** old\n<main>\n*** new\n<main id="top">\n`;
    const events = [...streamCall('apply_changes', { expectedSequence: 1, patch }, 7)];
    const end = events.pop();
    for (const event of events) {
      stream.update(event);
      vi.advanceTimersByTime(5);
    }
    expect(deltas.length).toBeGreaterThan(1);
    // No piece names a path cut short by the stream, such as "styles/th".
    expect(new Set(pieces(deltas).map((piece) => piece.path))).toEqual(
      new Set(['styles/theme.css', 'layouts/base.liquid']),
    );
    if (end) stream.update(end);
    expect(replay(deltas)).toEqual({
      '0:content': css,
      '1:oldText': '<main>',
      '1:newText': '<main id="top">',
    });
  });
});
