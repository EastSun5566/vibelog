import type { AssistantMessageEvent, ToolCall } from '@earendil-works/pi-ai';
import { parsePatch } from './patch.js';

/** What is new in one field of one change the model is still writing. */
export interface ChangePiece {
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

/** The file changes an `apply_changes` call has gained since the last event (ADR-030). */
export interface FileDelta {
  type: 'file.delta';
  /** The `apply_changes` call being written; its `tool.started` follows once it is complete. */
  toolCallId: string;
  pieces: ChangePiece[];
}

const FIELDS = {
  write: ['content'],
  replace: ['oldText', 'newText'],
} as const satisfies Record<ChangePiece['op'], readonly ChangePiece['field'][]>;

/** How often the drafts are sent, at most: every event is a row in the event log. */
const INTERVAL_MS = 300;
/**
 * `file.delta` events sent per model call, at most. The event log keeps the newest 5,000 events
 * of a generation, and a client that falls behind them starts again from the generation.
 */
const MAX_EVENTS = 600;

interface Draft {
  /** `contentIndex:change`: the change this field belongs to. */
  owner: string;
  toolCallId: string;
  change: number;
  path: string;
  op: ChangePiece['op'];
  field: ChangePiece['field'];
  value: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The changes of a patch being written (ADR-031 prototype), shaped like the JSON form's. Its
 * markers count only once their line has ended, so paths are whole; a patch that cannot be read
 * yet shows nothing.
 */
const patchChanges = (patch: string, ended: boolean): unknown[] | null => {
  const parsed = parsePatch(patch, { partial: !ended });
  return parsed.ok ? parsed.changes.map((item) => ({ ...item.change })) : null;
};

const commonPrefix = (left: string, right: string) => {
  const end = Math.min(left.length, right.length);
  let at = 0;
  while (at < end && left.charCodeAt(at) === right.charCodeAt(at)) at += 1;
  return at;
};

/**
 * Reads the file changes in an `apply_changes` call while the model streams its arguments, and
 * sends what is new as `file.delta` events, one per call at most every `intervalMs`. Arguments
 * stream as partial JSON: a string is read only once the key after it, or the next change, has
 * started, so a path or a change type is never sent half written. The text being written is
 * sent as it grows.
 *
 * When the call or the stream ends, only the changes the client already shows are completed:
 * the call runs right after, so a change first seen then would only delay the preview. Some
 * providers send nested arguments whole at the end (ADR-030).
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
  /** The changes the client shows, by `contentIndex:change`. */
  const shown = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let events = 0;

  const read = (contentIndex: number, call: Partial<ToolCall>, ended: boolean) => {
    if (call.name !== 'apply_changes' || !call.id || !isRecord(call.arguments)) return false;
    const { patch } = call.arguments;
    const changes = typeof patch === 'string' ? patchChanges(patch, ended) : call.arguments.changes;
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
        const owner = `${String(contentIndex)}:${String(index)}`;
        if (typeof value !== 'string') continue;
        drafts.set(`${owner}:${field}`, {
          owner,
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

  /** Sends what is new; at the end (`final`), only for the changes the client already shows. */
  const flush = (final: boolean) => {
    clearTimeout(timer);
    timer = undefined;
    const calls = new Map<string, ChangePiece[]>();
    for (const [key, draft] of drafts) {
      const before = sent.get(key);
      if (before === draft.value || (final && !shown.has(draft.owner))) continue;
      const offset = commonPrefix(before ?? '', draft.value);
      sent.set(key, draft.value);
      shown.add(draft.owner);
      const pieces = calls.get(draft.toolCallId) ?? [];
      pieces.push({
        change: draft.change,
        path: draft.path,
        op: draft.op,
        field: draft.field,
        offset,
        text: draft.value.slice(offset),
      });
      calls.set(draft.toolCallId, pieces);
    }
    for (const [toolCallId, pieces] of calls) {
      if (events >= maxEvents) return;
      events += 1;
      options.emit({ type: 'file.delta', toolCallId, pieces });
    }
  };

  return {
    /** Takes one event of the model's stream. */
    update(event: AssistantMessageEvent) {
      if (events >= maxEvents) return;
      if (event.type === 'toolcall_delta') {
        const block = event.partial.content[event.contentIndex];
        if (block?.type !== 'toolCall' || !read(event.contentIndex, block, false)) return;
        timer ??= setTimeout(() => {
          flush(false);
        }, intervalMs);
      } else if (event.type === 'toolcall_end') {
        if (read(event.contentIndex, event.toolCall, true)) flush(true);
      }
    },
    /** Sends the rest of what was being shown; the stream has ended. */
    flush: () => {
      flush(true);
    },
    /** Stops a pending send. */
    dispose() {
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
