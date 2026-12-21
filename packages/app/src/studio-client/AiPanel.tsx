import type {
  Diagnostic,
  Generation,
  GenerationEvent,
  GenerationScope,
  PreviewSessionView,
  ReadabilityIssue,
  Suggestion,
} from '@vibelog/core';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from './api.js';
import { applyFileDelta, draftLines, type ChangeDraft } from './drafts.js';
import { PICK_LIMITS } from './protocol.js';
import { ReadabilityChanges, type ReadabilityReport } from './Readability.js';
import {
  designChanges,
  matchable,
  universal,
  type DesignChanges,
  type RuleChange,
} from './rules.js';
import type { Matcher } from './Studio.js';
import { draftStylesheets } from './style-draft.js';

interface Activity {
  id: string;
  title: string;
  state: 'running' | 'done' | 'failed';
}

type Thinking = Extract<GenerationEvent, { type: 'assistant.thinking' }>;

type Ending = Extract<
  GenerationEvent,
  { type: 'session.completed' | 'session.failed' | 'session.cancelled' }
>;

export interface AiPanelProps {
  session: PreviewSessionView;
  /** Unsaved edits in the session or the editor: starting discards them. */
  unsaved: boolean;
  /** A session whose files the agent changed. */
  onSession: (session: PreviewSessionView) => void;
  onDiagnostics: (diagnostics: Diagnostic[]) => void;
  onRunning: (running: boolean) => void;
  /** The run ended (or its result was accepted): reload the history. */
  onSettled: () => Promise<void>;
  /** A prompt another panel asks for; a new `key` fills it in again. The writer still starts it. */
  request?: { prompt: string; key: number } | null;
  /** Checked CSS the AI is still writing, for the preview to show over the design; '' clears it. */
  onStyleDraft?: (css: string) => void;
  /** The element picked in the preview: the request is about it (ADR-039). */
  scope?: GenerationScope | null;
  onClearScope?: () => void;
  /** Checks which changed rules reach the picked element. */
  match?: Matcher;
  /** The design's readability report, refreshed after every sequence (ADR-040). */
  readability?: ReadabilityReport | null;
  /** The design's first stylesheet, where the readability tokens are. */
  stylesheet?: string;
}

/**
 * Where a changed rule stands against the picked element; `every` for `*` rules, which reach all
 * elements, and `unchecked` for one the frame cannot match (too long, or past its limit).
 */
type Reach = 'inside' | 'parent' | 'outside' | 'every' | 'unchecked';
interface RunChanges {
  changes: DesignChanges;
  /** For a scoped run: each rule's reach, in the order of `changes.rules`; null if unchecked. */
  reach: Reach[] | null;
  label: string | null;
}

/** How many changed rules the panel lists. */
const MAX_LISTED_RULES = 12;

const REACH_TEXT: Record<Reach, string> = {
  inside: 'this element',
  parent: 'a parent: may reach more',
  outside: 'outside your selection',
  every: 'every element',
  unchecked: 'not checked',
};

const CHANGE_TEXT: Record<RuleChange['change'], string> = {
  added: 'Added',
  changed: 'Changed',
  removed: 'Removed',
};

/** How often, at most, the CSS being written is checked and sent to the preview. */
const STYLE_DRAFT_INTERVAL_MS = 250;

/** Starting points for a writer who does not know what to ask: a click fills the prompt. */
const IDEAS = [
  {
    label: 'Editorial',
    prompt:
      'A calm editorial look: serif headings, generous spacing and a warm off-white background.',
  },
  {
    label: 'Minimal',
    prompt: 'A minimal look: lots of white space, no borders or boxes, and a single accent color.',
  },
  {
    label: 'Magazine',
    prompt:
      'A magazine-style home page: the newest post large at the top, the others in a grid of cards.',
  },
  {
    label: 'Dark and techy',
    prompt: 'A dark theme with a bright accent, monospace headings and code blocks that stand out.',
  },
  {
    label: 'Easier to read',
    prompt:
      'Keep the look, but make articles easier to read: larger text, a narrower column and more line spacing.',
  },
];

/**
 * The prompt after a click on an idea or a next step. The writer's own lines are kept, since a
 * programmatic change cannot be undone with Ctrl+Z; an idea already on the last line is swapped
 * for the new one, so clicking through ideas never piles them up.
 */
function withIdea(
  current: string,
  idea: string,
  offered: readonly { prompt: string }[] = IDEAS,
): string {
  const lines = current.trimEnd().split('\n');
  if (offered.some((other) => other.prompt === lines.at(-1)?.trim())) lines.pop();
  const typed = lines.join('\n').trimEnd();
  return typed.trim() === '' ? idea : `${typed}\n${idea}`;
}

const ENDINGS = new Set(['session.completed', 'session.failed', 'session.cancelled']);

/**
 * The AI panel: one request at a time, followed through the generation's event stream. Every
 * accepted change of the agent arrives as a new preview sequence, so the preview updates while
 * the agent works; the source editor is read-only until the run ends. A change the model is still
 * writing is shown as a diff; the styles in it reach the preview as they are written (ADR-034).
 */
export function AiPanel(props: AiPanelProps) {
  const {
    session,
    unsaved,
    onSession,
    onDiagnostics,
    onRunning,
    onSettled,
    request,
    onStyleDraft,
    scope = null,
    onClearScope,
    match,
    readability = null,
    stylesheet,
  } = props;
  const [prompt, setPrompt] = useState('');
  const [generation, setGeneration] = useState<Generation | null>(null);
  const [text, setText] = useState('');
  /** What the model is thinking before it writes; cleared once it writes or acts. */
  const [thinking, setThinking] = useState<Thinking | null>(null);
  const [activities, setActivities] = useState<Activity[]>([]);
  const [drafts, setDrafts] = useState<ChangeDraft[]>([]);
  const [ending, setEnding] = useState<Ending | null>(null);
  /** Next steps the agent offered for its result (ADR-038). */
  const [next, setNext] = useState<Suggestion[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  /** What the last run changed, rule by rule (ADR-039). */
  const [changed, setChanged] = useState<RunChanges | null>(null);
  /** The readability issues the design had when the followed run started (ADR-040). */
  const [readableBefore, setReadableBefore] = useState<ReadabilityIssue[] | null>(null);
  /** The files before the followed run, and the element it was about. */
  const before = useRef<{
    id: string;
    files: Record<string, string>;
    scope: GenerationScope | null;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLTextAreaElement | null>(null);
  const source = useRef<EventSource | null>(null);
  /** The generation whose events this panel follows. */
  const followed = useRef<string | null>(null);
  /** Text after a tool call starts a new paragraph: it is the agent's next turn. */
  const paragraph = useRef(false);
  const newest = useRef(session.sequence);
  const sessionId = session.id;

  /** Loads the session after the agent changed it; out-of-order answers are dropped. */
  const refresh = useCallback(async () => {
    const { session: next } = await api.get(sessionId);
    if (next.sequence < newest.current) return null;
    newest.current = next.sequence;
    onSession(next);
    return next;
  }, [sessionId, onSession]);

  const matcher = useRef(match);
  matcher.current = match;
  /** Lists what the run changed; for a scoped run, checks each rule against the element. */
  const review = useCallback(async (id: string, after: Readonly<Record<string, string>>) => {
    const start = before.current;
    if (start?.id !== id) return;
    const changes = designChanges(start.files, after);
    const scoped = start.scope;
    setChanged({ changes, reach: null, label: scoped?.label ?? null });
    if (!scoped || !changes.rules.length || !matcher.current) return;
    // The same rules the selection matches: `*` rules and unmatchable selectors are not sent.
    const checked = changes.rules
      .flatMap((item, index) => (matchable(item.rule) ? [index] : []))
      .slice(0, PICK_LIMITS.selectors);
    const result = await matcher.current(
      scoped.route,
      scoped.target,
      checked.map((index) => changes.rules[index]?.selector ?? ''),
    );
    if (!result?.found) return;
    const reach = changes.rules.map((item): Reach =>
      universal(item.selector) ? 'every' : 'unchecked',
    );
    checked.forEach((index, position) => {
      reach[index] = result.direct.includes(position)
        ? 'inside'
        : result.inherited.includes(position)
          ? 'parent'
          : 'outside';
    });
    setChanged((current) => (current?.changes === changes ? { ...current, reach } : current));
  }, []);

  const settle = useCallback(
    async (id: string) => {
      source.current?.close();
      source.current = null;
      const [{ generation: final }, next] = await Promise.all([api.generation(id), refresh()]);
      setGeneration(final);
      onRunning(false);
      if (next) void review(id, next.files).catch(() => undefined);
      await onSettled();
    },
    [refresh, review, onRunning, onSettled],
  );

  const follow = useCallback(
    (id: string) => {
      source.current?.close();
      followed.current = id;
      // The stream starts from the first event: build the run's view from scratch.
      setActivities([]);
      setDrafts([]);
      setText('');
      setThinking(null);
      setNext([]);
      paragraph.current = false;
      const events = api.events(id);
      source.current = events;
      events.onmessage = (message: MessageEvent<string>) => {
        const event = JSON.parse(message.data) as GenerationEvent;
        if (
          event.type === 'assistant.delta' ||
          event.type === 'file.delta' ||
          event.type === 'tool.started' ||
          ENDINGS.has(event.type)
        )
          setThinking(null);
        switch (event.type) {
          case 'assistant.thinking':
            setThinking(event);
            break;
          case 'assistant.delta': {
            const gap = paragraph.current;
            paragraph.current = false;
            setText((value) => (gap && value ? `${value}\n\n` : value) + event.text);
            break;
          }
          case 'file.delta':
            setDrafts((items) => applyFileDelta(items, event));
            break;
          case 'tool.started':
            paragraph.current = true;
            setActivities((items) => [
              ...items,
              { id: event.toolCallId, title: event.title, state: 'running' },
            ]);
            break;
          case 'tool.completed':
            // The call ran: an accepted change is in the preview now, a rejected one is gone.
            setDrafts((items) => items.filter((item) => item.toolCallId !== event.toolCallId));
            setActivities((items) =>
              items.map((item) =>
                item.id === event.toolCallId
                  ? { ...item, state: event.ok ? 'done' : 'failed' }
                  : item,
              ),
            );
            break;
          case 'diagnostics.updated':
            onDiagnostics(event.diagnostics);
            break;
          case 'preview.updated':
            void refresh().catch(() => undefined);
            break;
          case 'suggestions.updated':
            setNext(event.suggestions);
            break;
          default:
            if (ENDINGS.has(event.type)) {
              setDrafts([]);
              setEnding(event as Ending);
              void settle(id).catch((cause: unknown) => {
                setProblem(cause instanceof Error ? cause.message : String(cause));
              });
            }
        }
      };
      // Older events are gone: start again from the generation and its session as they are.
      events.addEventListener('reset', (message: MessageEvent<string>) => {
        const { generation: current } = JSON.parse(message.data) as { generation: Generation };
        setGeneration(current);
        setActivities([]);
        setDrafts([]);
        setText('');
        setThinking(null);
        if (current.status !== 'queued' && current.status !== 'running')
          void settle(id).catch(() => undefined);
        else void refresh().catch(() => undefined);
      });
    },
    [onDiagnostics, refresh, settle],
  );

  // A generation already running for this session (the page was reloaded): follow it.
  const attached = useRef(false);
  useEffect(() => {
    if (attached.current || !session.generationId || followed.current === session.generationId)
      return;
    attached.current = true;
    const id = session.generationId;
    onRunning(true);
    api.generation(id).then(
      ({ generation: current }) => {
        setGeneration(current);
        setPrompt(current.prompt);
        follow(id);
      },
      () => {
        onRunning(false);
      },
    );
  }, [session.generationId, follow, onRunning]);
  useEffect(() => () => source.current?.close(), []);

  useEffect(() => {
    if (!request) return;
    setPrompt(request.prompt);
    input.current?.focus();
  }, [request]);

  const running = generation?.status === 'queued' || generation?.status === 'running';
  // After a completed run, its own next steps replace the starting ideas.
  const offered: readonly { label: string; prompt: string }[] =
    generation?.status === 'completed' && next.length ? next : IDEAS;
  const files = session.files;
  const drafted = useMemo(
    () => drafts.map((draft) => ({ draft, lines: draftLines(draft, files) })),
    [drafts, files],
  );

  // ---- Styles the AI is still writing reach the preview (ADR-034). ----
  const overlay = useMemo(() => draftStylesheets(drafts, files), [drafts, files]);
  const styleDraft = useRef({
    /** What to send next, and the sequence it was written against. */
    latest: { css: '', sequence: session.sequence },
    timer: null as ReturnType<typeof setTimeout> | null,
    inFlight: false,
    dirty: false,
    /** Bumped when the overlay is cleared: answers to earlier requests are dropped. */
    epoch: 0,
    shown: false,
  });
  styleDraft.current.latest = { css: overlay, sequence: session.sequence };
  const report = useRef(onStyleDraft);
  report.current = onStyleDraft;

  const clearStyleDraft = useCallback(() => {
    const state = styleDraft.current;
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    state.dirty = false;
    state.epoch += 1;
    if (state.shown) {
      state.shown = false;
      report.current?.('');
    }
  }, []);

  const sendStyleDraft = useCallback(async () => {
    const state = styleDraft.current;
    state.timer = null;
    const { css, sequence } = state.latest;
    if (css === '') return;
    const epoch = state.epoch;
    state.inFlight = true;
    try {
      const checked = await api.styleDraft(sessionId, css);
      // A draft that is not valid yet keeps the last valid one on screen.
      if (
        checked.css &&
        epoch === state.epoch &&
        state.latest.sequence === sequence &&
        state.latest.css !== ''
      ) {
        state.shown = true;
        report.current?.(checked.css);
      }
    } catch {
      // Refused (e.g. longer than the server checks) or unreachable: show no stale draft.
      if (epoch === state.epoch && state.shown) {
        state.shown = false;
        report.current?.('');
      }
    } finally {
      state.inFlight = false;
      if (state.dirty) {
        state.dirty = false;
        state.timer = setTimeout(() => void sendStyleDraft(), STYLE_DRAFT_INTERVAL_MS);
      }
    }
  }, [sessionId]);

  useEffect(() => {
    if (!onStyleDraft) return;
    const state = styleDraft.current;
    if (overlay === '') {
      clearStyleDraft();
      return;
    }
    if (state.inFlight) state.dirty = true;
    else state.timer ??= setTimeout(() => void sendStyleDraft(), STYLE_DRAFT_INTERVAL_MS);
  }, [overlay, onStyleDraft, clearStyleDraft, sendStyleDraft]);

  // A new sequence is a new page in the frame: its design already holds what was accepted.
  useEffect(clearStyleDraft, [session.sequence, clearStyleDraft]);
  useEffect(() => clearStyleDraft, [clearStyleDraft]);

  const start = async () => {
    const request = prompt.trim();
    if (!request || running) return;
    if (
      unsaved &&
      !window.confirm('Discard the edits that are not saved and start from the saved design?')
    )
      return;
    setProblem(null);
    setEnding(null);
    setChanged(null);
    setReadableBefore(null);
    setBusy(true);
    try {
      newest.current = session.sequence;
      const files = session.files;
      // The report of the design the run starts from: unsaved edits are discarded first.
      const issuesBefore = readability?.sequence === session.sequence ? readability.issues : null;
      const { generation: started } = await api.generate(session.id, request, unsaved, scope);
      // Unsaved edits were discarded: the run starts from the saved design, read back here.
      before.current = {
        id: started.id,
        files: unsaved ? (await api.get(session.id)).session.files : files,
        scope: started.scope ?? null,
      };
      setReadableBefore(
        unsaved || !issuesBefore ? (await api.readability(session.id)).issues : issuesBefore,
      );
      setGeneration(started);
      onRunning(true);
      follow(started.id);
    } catch (cause) {
      setProblem(
        cause instanceof ApiError && cause.code === 'busy'
          ? 'Another AI request is running for this blog. Try again when it has finished.'
          : cause instanceof Error
            ? cause.message
            : String(cause),
      );
    } finally {
      setBusy(false);
    }
  };

  const act = async (work: () => Promise<void>) => {
    setProblem(null);
    setBusy(true);
    try {
      await work();
    } catch (cause) {
      setProblem(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  const cancel = () =>
    act(async () => {
      if (generation) await api.cancel(generation.id);
    });
  const accept = () =>
    act(async () => {
      if (!generation) return;
      setGeneration((await api.accept(generation.id)).generation);
      await refresh();
      await onSettled();
    });
  const discard = () =>
    act(async () => {
      const { session: next } = await api.discard(session.id);
      newest.current = next.sequence;
      onSession(next);
      onDiagnostics([]);
    });

  // The result can be kept only while the preview still shows exactly what the agent left.
  const keepable =
    generation !== null &&
    generation.recoverable &&
    generation.acceptedRevisionId === null &&
    session.unsaved &&
    session.generationId === null &&
    session.sequence === generation.workspaceSequence;

  return (
    <div className="studio-ai">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void start();
        }}
      >
        <label htmlFor="ai-prompt">Describe the design you want</label>
        {scope && !running ? (
          <p className="studio-ai-scope">
            <span>
              Only: <strong>{scope.label}</strong>
            </span>
            {onClearScope ? (
              <button type="button" aria-label="Ask about the whole design" onClick={onClearScope}>
                ×
              </button>
            ) : null}
          </p>
        ) : null}
        <textarea
          ref={input}
          id="ai-prompt"
          value={prompt}
          rows={4}
          maxLength={4000}
          placeholder="Colors, type, layout or mood, in your own words"
          disabled={running}
          onChange={(event) => {
            setPrompt(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void start();
            }
          }}
        />
        {running ? null : (
          <div
            className="studio-ai-ideas"
            role="group"
            aria-label={offered === IDEAS ? 'Ideas' : 'Next steps'}
            data-kind={offered === IDEAS ? 'ideas' : 'next'}
          >
            <span aria-hidden="true">{offered === IDEAS ? 'Try' : 'Next'}</span>
            {offered.map((idea) => (
              <button
                key={idea.label}
                type="button"
                title={idea.prompt}
                aria-pressed={prompt === idea.prompt}
                onClick={() => {
                  setPrompt(withIdea(prompt, idea.prompt, offered));
                  input.current?.focus();
                }}
              >
                {idea.label}
              </button>
            ))}
          </div>
        )}
        <div className="studio-ai-actions">
          {running ? (
            <button type="button" onClick={() => void cancel()} disabled={busy}>
              Cancel
            </button>
          ) : (
            <button type="submit" className="primary" disabled={busy || !prompt.trim()}>
              Generate
            </button>
          )}
        </div>
      </form>
      <p className="studio-ai-promise">
        The AI changes layout and styles only. Your posts, titles and descriptions always show as
        you wrote them.
      </p>
      {problem ? <p className="studio-problem">{problem}</p> : null}
      {generation ? (
        <section className="studio-ai-run" aria-live="polite" data-status={generation.status}>
          <p className="studio-ai-state">
            {running ? (
              drafted.length ? (
                'The AI is writing a change. Styles show in the preview as they are written; layout changes show once the change is complete.'
              ) : thinking ? (
                <>
                  The AI is thinking before it changes the design.{' '}
                  {/* Counts every second: kept out of what screen readers announce. */}
                  <span aria-hidden="true">{String(Math.round(thinking.elapsedMs / 1000))} s</span>
                </>
              ) : (
                'The AI is editing the design. The preview updates after every accepted change.'
              )
            ) : generation.status === 'completed' ? (
              ending?.type === 'session.completed' && !ending.changed ? (
                'Done. Nothing needed to change.'
              ) : (
                'Done. Saved as a new revision.'
              )
            ) : generation.status === 'cancelled' ? (
              'Cancelled.'
            ) : (
              `Stopped: ${generation.error?.message ?? 'the request failed'}`
            )}
          </p>
          {running && thinking ? (
            <p className="studio-ai-thinking" aria-live="off">
              …{thinking.excerpt}
            </p>
          ) : null}
          {activities.length ? (
            <ol className="studio-ai-activity">
              {activities.map((item) => (
                <li key={item.id} data-state={item.state}>
                  {item.title}
                </li>
              ))}
            </ol>
          ) : null}
          {drafted.length ? (
            <div className="studio-diff studio-ai-drafts" aria-label="Changes being written">
              {drafted.map(({ draft, lines }) => (
                <details key={draft.key} open>
                  <summary>
                    {draft.path} <small>{draft.op === 'write' ? 'writing' : 'replacing'}</small>
                  </summary>
                  <pre>
                    {lines.map((line, index) => (
                      <span key={String(index)} data-kind={line.kind}>
                        {line.kind === 'added' ? '+ ' : line.kind === 'removed' ? '- ' : '  '}
                        {line.text}
                        {'\n'}
                      </span>
                    ))}
                  </pre>
                </details>
              ))}
            </div>
          ) : null}
          {text ? <p className="studio-ai-text">{text}</p> : null}
          {changed && !running ? <Changes run={changed} /> : null}
          {readableBefore && !running && readability?.sequence === session.sequence ? (
            <ReadabilityChanges
              before={readableBefore}
              after={readability.issues}
              css={stylesheet === undefined ? undefined : session.files[stylesheet]}
            />
          ) : null}
          {keepable ? (
            <div className="studio-ai-actions">
              <span>The preview shows the AI’s last valid design.</span>
              <button type="button" className="primary" onClick={() => void accept()}>
                Keep it
              </button>
              <button type="button" onClick={() => void discard()}>
                Discard
              </button>
            </div>
          ) : generation.acceptedRevisionId ? (
            <p className="studio-ai-state">Kept as a new revision.</p>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

/** What a run changed: rules, shared tokens and layout files (ADR-039). */
function Changes({ run }: { run: RunChanges }) {
  const { changes, reach, label } = run;
  if (!changes.rules.length && !changes.tokens.length && !changes.files.length) return null;
  const outside = reach?.filter((item) => item === 'outside').length ?? 0;
  return (
    <details className="studio-ai-changes" open={outside > 0}>
      <summary>
        What changed
        {label && outside ? (
          <small>
            {' '}
            · {String(outside)} rule{outside === 1 ? '' : 's'} outside {label}
          </small>
        ) : null}
      </summary>
      <ul>
        {changes.rules.slice(0, MAX_LISTED_RULES).map((item, index) => (
          <li
            key={`${item.path}:${item.context}:${item.selector}:${String(index)}`}
            data-reach={reach?.[index]}
          >
            {CHANGE_TEXT[item.change]} <code>{item.selector}</code>
            {item.context ? <small> {item.context}</small> : null} <small>{item.path}</small>
            {reach?.[index] ? <em> {REACH_TEXT[reach[index]]}</em> : null}
          </li>
        ))}
        {changes.rules.length > MAX_LISTED_RULES ? (
          <li>and {String(changes.rules.length - MAX_LISTED_RULES)} more rules</li>
        ) : null}
        {changes.tokens.map((item) => (
          <li key={`${item.path}:${item.name}`} data-reach={label ? 'shared' : undefined}>
            <code>{item.name}</code>: {item.before ?? 'none'} → {item.after ?? 'none'}{' '}
            <em>affects the whole design</em>
          </li>
        ))}
        {changes.files.length ? <li>Layout files: {changes.files.join(', ')}</li> : null}
      </ul>
    </details>
  );
}
