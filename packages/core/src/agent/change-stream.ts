import type { AssistantMessageEvent, ToolCall } from '@earendil-works/pi-ai';

/** A piece of a file change the model is still writing (ADR-022). */
export interface FileDelta {
  type: 'file.delta';
  /** The `apply_changes` call being written; its `tool.started` follows once it is complete. */
  toolCallId: string;
  /** The change's index in the call's `changes`. */
  change: number;
  path: string;
  op: 'write' | 'replace';
  /** `content` of a write, `oldText` or `newText` of a replace. */
  field: 'content' | 'oldText' | 'newText';
  /** The value so far is the earlier value cut at `offset`, followed by `text`. */
  offset: number;
  text: string;
}

const FIELDS = {
  write: ['content'],
  replace: ['oldText', 'newText'],
} as const satisfies Record<FileDelta['op'], readonly FileDelta['field'][]>;

/** How often the drafts are sent, at most: every event is a row in the event log. */
const INTERVAL_MS = 300;
/**
 * `file.delta` events sent per model call, at most. The event log keeps the newest 5,000 events
 * of a generation, and a client that falls behind them starts again from the generation.
 */
const MAX_EVENTS = 600;

interface Draft {
  toolCallId: string;
  change: number;
  path: string;
  op: FileDelta['op'];
  field: FileDelta['field'];
  value: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const commonPrefix = (left: string, right: string) => {
  const end = Math.min(left.length, right.length);
  let at = 0;
  while (at < end && left.charCodeAt(at) === right.charCodeAt(at)) at += 1;
  return at;
};

/**
 * Reads the file changes in an `apply_changes` call while the model streams its arguments, and
 * sends what is new as `file.delta` events, at most every `intervalMs`. Arguments stream as
 * partial JSON: a string is read only once the key after it, or the next change, has started, so
 * a path or a change type is never sent half written. The text being written is sent as it grows.
 * Nothing here is applied: the call still runs, and is validated, once the model has finished it.
 */
export function createChangeStream(options: {
  emit: (delta: FileDelta) => void;
  intervalMs?: number;
  maxEvents?: number;
}) {
  const intervalMs = options.intervalMs ?? INTERVAL_MS;
  const maxEvents = options.maxEvents ?? MAX_EVENTS;
  /** The newest value of every field, by `contentIndex:change:field`. */
  const drafts = new Map<string, Draft>();
  /** What the client has of every field. */
  const sent = new Map<string, string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let events = 0;

  const read = (contentIndex: number, call: Partial<ToolCall>, ended: boolean) => {
    if (call.name !== 'apply_changes' || !call.id || !isRecord(call.arguments)) return false;
    const changes = call.arguments.changes;
    if (!Array.isArray(changes)) return false;
    let found = false;
    changes.forEach((change: unknown, index) => {
      if (!isRecord(change)) return;
      const keys = Object.keys(change);
      const done = (key: string) =>
        ended || index < changes.length - 1 || keys.indexOf(key) < keys.length - 1;
      const { type, path } = change;
      if (type !== 'write' && type !== 'replace') return;
      if (!done('type') || typeof path !== 'string' || !path || !done('path')) return;
      for (const field of FIELDS[type]) {
        const value = change[field];
        if (typeof value !== 'string') continue;
        drafts.set(`${String(contentIndex)}:${String(index)}:${field}`, {
          toolCallId: call.id ?? '',
          change: index,
          path,
          op: type,
          field,
          value,
        });
        found = true;
      }
    });
    return found;
  };

  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    for (const [key, draft] of drafts) {
      if (events >= maxEvents) return;
      const before = sent.get(key) ?? '';
      if (before === draft.value && sent.has(key)) continue;
      const offset = commonPrefix(before, draft.value);
      sent.set(key, draft.value);
      events += 1;
      options.emit({
        type: 'file.delta',
        toolCallId: draft.toolCallId,
        change: draft.change,
        path: draft.path,
        op: draft.op,
        field: draft.field,
        offset,
        text: draft.value.slice(offset),
      });
    }
  };

  return {
    /** Takes one event of the model's stream. */
    update(event: AssistantMessageEvent) {
      if (events >= maxEvents) return;
      if (event.type === 'toolcall_delta') {
        const block = event.partial.content[event.contentIndex];
        if (block?.type !== 'toolCall' || !read(event.contentIndex, block, false)) return;
        timer ??= setTimeout(flush, intervalMs);
      } else if (event.type === 'toolcall_end') {
        if (read(event.contentIndex, event.toolCall, true)) flush();
      }
    },
    /** Sends what is left; the stream has ended. */
    flush,
    /** Stops a pending send. */
    dispose() {
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
