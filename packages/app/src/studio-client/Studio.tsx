import type { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type {
  DesignRevision,
  Diagnostic,
  FileDiff,
  PostToCheck,
  PreviewSessionView,
} from '@vibelog/core';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AiPanel } from './AiPanel.js';
import { api, ApiError } from './api.js';
import type { Highlighter } from './Changes.js';
import { fileState, goToLine, showDiagnostics } from './editor.js';
import {
  checkFit,
  fitPrompt,
  lastStylesheet,
  readDismissed,
  withFix,
  writeDismissed,
  type FitCode,
  type FitSuggestion,
  type Screen,
} from './fit.js';
import { FitBar } from './FitBar.js';
import { History } from './History.js';
import { PICK_LIMITS, readFrameMessage, routeOf } from './protocol.js';
import { Publish } from './Publish.js';
import { ReadabilityCard, type ReadabilityReport } from './Readability.js';
import { cssRules, matchable, type CssRule } from './rules.js';
import { SelectionCard, scopeSelectors, type ElementSelection } from './Selection.js';
import {
  addStep,
  endStep,
  noSteps,
  stepBack,
  stepForward,
  stepsAfterSave,
  stepsOver,
  type Steps,
} from './steps.js';
import { StylePanel } from './StylePanel.js';
import { readKnobs, REQUIRED_TOKENS, stylesheetOf, type BlogDna } from './style.js';

const VIEWPORTS = {
  desktop: { label: 'Desktop', width: null },
  tablet: { label: 'Tablet', width: 820 },
  mobile: { label: 'Mobile', width: 390 },
} as const;
type Viewport = keyof typeof VIEWPORTS;
type Panel = 'ai' | 'style' | 'source' | 'diagnostics' | 'history';

/** Brings a design back to the Style panel's variables while keeping how it looks. */
const RECONNECT_PROMPT = `Keep the look exactly as it is, but make the quick style controls work again: declare ${REQUIRED_TOKENS.join(', ')} with the current colors and body font in the first :root rule of the main stylesheet, and use them with var() wherever the design sets the page background, text color, link color and body font.`;
type Status = 'loading' | 'idle' | 'applying' | 'invalid' | 'saving' | 'error';
/** How long a sequence stays before its readability is measured, so typing does not flood. */
const READABILITY_DELAY_MS = 300;

/** Where the preview frame should be: changes when the Studio, not the frame, moves it. */
interface Target {
  route: string;
  sequence: number;
}

/** How long the design rests before posts are measured against it: up to 14 page loads. */
const FIT_DELAY_MS = 3_000;
/** The preview's size button for the screen a post was measured at. */
const SCREEN_VIEWPORT: Readonly<Record<Screen, Viewport>> = { phone: 'mobile', desktop: 'desktop' };

const APPLY_DELAY_MS = 250;
/** Typing again after this long is another step for Undo. */
const TYPING_PAUSE_MS = 1000;
/** How long a match waits for the frame before it gives up (a page can be loading). */
const MATCH_TIMEOUT_MS = 10_000;

/** What the frame answers for one element and a list of selectors (ADR-039). */
export interface MatchResult {
  found: boolean;
  direct: number[];
  inherited: number[];
}
/** Matches selectors against an element of the page shown, or null when it cannot. */
export type Matcher = (
  route: string,
  target: string,
  selectors: string[],
) => Promise<MatchResult | null>;

/** Every rule of the design's stylesheets, as many as the frame matches at once. */
function designRules(files: Readonly<Record<string, string>>): CssRule[] {
  return Object.keys(files)
    .filter((path) => path.endsWith('.css'))
    .sort()
    .flatMap((path) => cssRules(path, files[path] ?? ''))
    .filter(matchable)
    .slice(0, PICK_LIMITS.selectors);
}
const rulesAt = (rules: readonly CssRule[], indexes: readonly number[]) =>
  indexes.flatMap((index) => (rules[index] ? [rules[index]] : []));

/** The design's files by folder: styles first, which is what people most often change. */
export function fileGroups(files: readonly string[]): { folder: string; paths: string[] }[] {
  const groups = new Map<string, string[]>();
  for (const path of [...files].sort()) {
    const folder = path.includes('/') ? path.slice(0, path.indexOf('/')) : 'other files';
    groups.set(folder, [...(groups.get(folder) ?? []), path]);
  }
  const rank = (folder: string) => (folder === 'styles' ? 0 : folder === 'other files' ? 2 : 1);
  return [...groups]
    .map(([folder, paths]) => ({ folder, paths }))
    .sort((a, b) => rank(a.folder) - rank(b.folder));
}

export function Studio({
  blogId,
  ai,
  publish,
  homeUrl,
  dna,
}: {
  blogId: string;
  ai: boolean;
  /** The Studio can publish the draft. */
  publish: boolean;
  /** The application page the Studio was opened from. */
  homeUrl?: string;
  /** The look the blog's notes suggest (ADR-036). */
  dna?: BlogDna | undefined;
}) {
  const [session, setSession] = useState<PreviewSessionView | null>(null);
  const [previewBase, setPreviewBase] = useState('');
  const [status, setStatus] = useState<Status>('loading');
  const [problem, setProblem] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState<Diagnostic[]>([]);
  /** The list is about typed text that was refused: once that text is gone, so is the list. */
  const refused = useRef(false);
  const listProblems = useCallback((items: Diagnostic[], options: { refused?: boolean } = {}) => {
    refused.current = options.refused ?? false;
    setDiagnostics(items);
  }, []);
  const dropRefused = useCallback(() => {
    if (refused.current) listProblems([]);
  }, [listProblems]);
  const [buffers, setBuffers] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState('styles/theme.css');
  // Most writers start from a prompt; the source files are one tab away.
  const [panel, setPanel] = useState<Panel>(ai ? 'ai' : 'style');
  /** On a phone the controls are a sheet below the preview, closed at first. */
  const [sheet, setSheet] = useState(false);
  const openPanel = (name: Panel) => {
    setPanel(name);
    setSheet(true);
  };
  const [viewport, setViewport] = useState<Viewport>('desktop');
  const [route, setRoute] = useState('/');
  const [routeInput, setRouteInput] = useState('/');
  const [target, setTarget] = useState<Target | null>(null);
  const [past, setPast] = useState<string[]>([]);
  const [future, setFuture] = useState<string[]>([]);
  const [revisions, setRevisions] = useState<DesignRevision[]>([]);
  const [diff, setDiff] = useState<{ revision: DesignRevision; files: FileDiff[] } | null>(null);
  /** Bumped when files change from outside the editor (undo, redo, restore, conflicts). */
  const [external, setExternal] = useState(0);
  /** A prompt the Style panel puts in the AI panel. */
  const [aiRequest, setAiRequest] = useState<{ prompt: string; key: number } | null>(null);
  /** An AI generation holds the session: the editor and the revision actions wait. */
  const [generating, setGenerating] = useState(false);
  /** What the current design's CSS gets wrong for reading (ADR-040). */
  const [readability, setReadability] = useState<ReadabilityReport | null>(null);
  /** Pick mode in the preview, and the element picked (ADR-039). */
  const [picking, setPicking] = useState(false);
  const [selection, setSelection] = useState<ElementSelection | null>(null);
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const pickingRef = useRef(picking);
  pickingRef.current = picking;

  const sessionRef = useRef(session);
  sessionRef.current = session;
  const sessionId = session?.id;
  const sequence = session?.sequence;
  useEffect(() => {
    if (sessionId === undefined || sequence === undefined) return undefined;
    const timeout = setTimeout(() => {
      api.readability(sessionId).then(
        (report) => {
          // An answer for an older sequence is dropped: a newer request follows.
          if (report.sequence === sessionRef.current?.sequence) setReadability(report);
        },
        () => undefined,
      );
    }, READABILITY_DELAY_MS);
    return () => {
      clearTimeout(timeout);
    };
  }, [sessionId, sequence]);
  const buffersRef = useRef(buffers);
  buffersRef.current = buffers;
  const frame = useRef<HTMLIFrameElement>(null);
  /** Checked CSS the AI is still writing, shown over the design in the frame (ADR-034). */
  const styleDraft = useRef('');
  const [drafting, setDrafting] = useState(false);
  const showStyleDraft = useCallback((css: string) => {
    styleDraft.current = css;
    setDrafting(css !== '');
    frame.current?.contentWindow?.postMessage({ type: 'vibe:style-draft', css }, '*');
  }, []);
  const loaded = useRef(false);
  const expected = useRef<string | null>(null);
  const scroll = useRef(new Map<string, number>());
  const pendingScroll = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flight = useRef<{ running: boolean; again: boolean }>({ running: false, again: false });
  const routeRef = useRef('/');

  // ---- Matching selectors in the frame (ADR-039). ----
  /** The sequence of the page the frame shows; matches wait for the current one. */
  const pageSequence = useRef<number | null>(null);
  /** Matches waiting for the frame: each for one route, for the selection or a run's review. */
  const matching = useRef(
    new Map<
      number,
      {
        route: string;
        target: string;
        selectors: string[];
        selection: boolean;
        resolve: (result: MatchResult | null) => void;
      }
    >(),
  );
  const matchCount = useRef(0);
  const postMatch = (id: number, request: { target: string; selectors: string[] }) => {
    frame.current?.contentWindow?.postMessage(
      { type: 'vibe:match', id, target: request.target, selectors: request.selectors },
      '*',
    );
  };
  const request = useCallback(
    (on: string, target: string, selectors: string[], selection: boolean) =>
      new Promise<MatchResult | null>((resolve) => {
        if (routeOf(routeRef.current) !== routeOf(on)) {
          resolve(null);
          return;
        }
        matchCount.current += 1;
        const id = matchCount.current;
        const request = {
          route: routeOf(on),
          target,
          selectors: selectors.slice(0, PICK_LIMITS.selectors),
          selection,
          resolve,
        };
        matching.current.set(id, request);
        if (pageSequence.current === sessionRef.current?.sequence) postMatch(id, request);
        setTimeout(() => {
          if (matching.current.delete(id)) resolve(null);
        }, MATCH_TIMEOUT_MS);
      }),
    [],
  );
  const match = useCallback<Matcher>(
    (on, target, selectors) => request(on, target, selectors, false),
    [request],
  );
  // ---- Outlining the elements of a summary line (ADR-041). ----
  const highlighting = useRef<{ id: number; resolve: (count: number | null) => void } | null>(null);
  const highlight = useCallback<Highlighter>(
    (line, reveal) =>
      new Promise((resolve) => {
        highlighting.current?.resolve(null);
        matchCount.current += 1;
        const id = matchCount.current;
        highlighting.current = { id, resolve };
        frame.current?.contentWindow?.postMessage(
          {
            type: 'vibe:highlight',
            id,
            selectors: line?.selectors.slice(0, PICK_LIMITS.selectors) ?? [],
            tokens: line?.tokens ?? [],
            reveal,
          },
          '*',
        );
      }),
    [],
  );
  /** Drops waiting matches, e.g. those of a cleared selection: their answers are not wanted. */
  const dropMatches = useCallback(
    (keep: (item: { route: string; selection: boolean }) => boolean) => {
      for (const [id, item] of matching.current)
        if (!keep(item)) {
          matching.current.delete(id);
          item.resolve(null);
        }
    },
    [],
  );
  /** Matches the selection again against the page and the files as they are now. */
  const rematches = useRef(0);
  const rematch = useCallback(() => {
    const picked = selectionRef.current;
    const current = sessionRef.current;
    if (!picked || !current) return;
    const rules = designRules({ ...current.files, ...buffersRef.current });
    rematches.current += 1;
    const turn = rematches.current;
    void request(
      picked.route,
      picked.target,
      rules.map((rule) => rule.selector),
      true,
    ).then((result) => {
      if (!result || turn !== rematches.current) return;
      setSelection((value) =>
        value && value.target === picked.target && value.route === picked.route
          ? {
              ...value,
              found: result.found,
              direct: rulesAt(rules, result.direct),
              inherited: rulesAt(rules, result.inherited),
            }
          : value,
      );
    });
  }, [request]);
  const clearSelection = useCallback(() => {
    selectionRef.current = null;
    rematches.current += 1;
    setSelection(null);
    // A match still waiting would outline the element again on the next page.
    dropMatches((item) => !item.selection);
    // An empty target outlines nothing.
    frame.current?.contentWindow?.postMessage(
      { type: 'vibe:match', id: 0, target: '', selectors: [] },
      '*',
    );
  }, [dropMatches]);

  const fail = useCallback((cause: unknown) => {
    setStatus('error');
    setProblem(cause instanceof Error ? cause.message : String(cause));
  }, []);

  // ---- Undo and Redo of the edits since the last save. ----
  const [steps, setSteps] = useState<Steps>(() => noSteps(''));
  const stepsRef = useRef(steps);
  const keepSteps = useCallback((next: Steps) => {
    stepsRef.current = next;
    setSteps(next);
  }, []);
  /** One press of a pointer or a key, e.g. a whole drag of a slider, makes one step. */
  const gesture = useRef(0);
  /** Typing makes a step at each pause. */
  const typing = useRef({ run: 0, at: 0 });
  useEffect(() => {
    const begin = (event: Event) => {
      if (event instanceof KeyboardEvent && event.repeat) return;
      gesture.current += 1;
    };
    window.addEventListener('pointerdown', begin, true);
    window.addEventListener('keydown', begin, true);
    return () => {
      window.removeEventListener('pointerdown', begin, true);
      window.removeEventListener('keydown', begin, true);
    };
  }, []);
  /** Remembers a change before it is made. */
  const remember = useCallback(
    (path: string, after: string, typed: boolean) => {
      const current = sessionRef.current;
      if (!current) return;
      let mark = `gesture-${String(gesture.current)}`;
      if (typed) {
        const now = Date.now();
        if (now - typing.current.at > TYPING_PAUSE_MS) typing.current.run += 1;
        typing.current.at = now;
        mark = `typing-${String(typing.current.run)}`;
      }
      const before = buffersRef.current[path] ?? current.files[path] ?? '';
      const own = stepsOver(stepsRef.current, current.baseDesignRevisionId);
      keepSteps(addStep(own, { path, before, after, mark }));
    },
    [keepSteps],
  );

  /** Takes a session from the server; moves the preview when its design changed. */
  const adopt = useCallback(
    (next: PreviewSessionView, options: { external?: boolean } = {}) => {
      const previous = sessionRef.current;
      sessionRef.current = next;
      setSession(next);
      if (options.external) {
        // The edits are gone, and their steps with them.
        keepSteps(noSteps(''));
        setBuffers({});
        buffersRef.current = {};
        setExternal((value) => value + 1);
      }
      if (!previous || previous.sequence !== next.sequence)
        setTarget((current) => ({
          route: current?.route ?? next.currentRoute,
          sequence: next.sequence,
        }));
    },
    [keepSteps],
  );

  const loadHistory = useCallback(async () => {
    const current = sessionRef.current;
    if (!current) return;
    setRevisions((await api.history(current.id)).revisions);
  }, []);

  const fromAgent = useCallback(
    (next: PreviewSessionView) => {
      adopt(next, { external: true });
      dropRefused();
    },
    [adopt, dropRefused],
  );
  const settled = useCallback(async () => {
    await loadHistory();
  }, [loadHistory]);

  const started = useRef(false);
  useEffect(() => {
    // One session per page, even when React runs effects twice in development.
    if (started.current) return;
    started.current = true;
    api
      .open(blogId)
      .then(({ session: opened, previewBase: base }) => {
        setPreviewBase(base);
        setRoute(opened.currentRoute);
        setRouteInput(opened.currentRoute);
        adopt(opened);
        setTarget({ route: opened.currentRoute, sequence: opened.sequence });
        setStatus('idle');
        return loadHistory();
      })
      .catch(fail);
  }, [blogId, adopt, fail, loadHistory]);

  // ---- Applying edits: every pause in typing becomes one workspace transaction. ----
  const flush = useCallback(async () => {
    const state = flight.current;
    if (state.running) {
      state.again = true;
      return;
    }
    const current = sessionRef.current;
    if (!current) return;
    const dirty = Object.entries(buffersRef.current).filter(
      ([path, text]) => current.files[path] !== text,
    );
    if (!dirty.length) {
      // Back to the accepted files (e.g. the edit was undone): nothing to apply, no errors.
      dropRefused();
      setStatus((value) => (value === 'invalid' ? 'idle' : value));
      return;
    }
    state.running = true;
    setStatus('applying');
    try {
      const response = await api.changes(
        current.id,
        current.sequence,
        dirty.map(([path, content]) => ({ type: 'write' as const, path, content })),
      );
      if (response.ok) {
        adopt(response.session);
        const files = response.session.files;
        const remaining = Object.fromEntries(
          Object.entries(buffersRef.current).filter(([path, text]) => files[path] !== text),
        );
        buffersRef.current = remaining;
        setBuffers(remaining);
        listProblems(response.diagnostics);
        setStatus('idle');
      } else if (response.conflict) {
        // Someone else moved the session: take it and try again on top of it.
        adopt(response.session);
        state.again = true;
      } else {
        listProblems(response.diagnostics, { refused: true });
        setStatus('invalid');
      }
    } catch (cause) {
      fail(cause);
    } finally {
      state.running = false;
      if (state.again) {
        state.again = false;
        void flush();
      }
    }
  }, [adopt, fail, dropRefused, listProblems]);

  const edit = useCallback(
    (path: string, text: string) => {
      const next = { ...buffersRef.current, [path]: text };
      buffersRef.current = next;
      setBuffers(next);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => void flush(), APPLY_DELAY_MS);
    },
    [flush],
  );
  const type = useCallback(
    (path: string, text: string) => {
      remember(path, text, true);
      edit(path, text);
    },
    [remember, edit],
  );

  // ---- The source editor. ----
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const states = useRef(new Map<string, EditorState>());
  const openPath = useRef<string | null>(null);
  const seenExternal = useRef(external);
  const ready = session !== null;
  useEffect(() => {
    const current = sessionRef.current;
    if (!host.current || !current) return;
    if (seenExternal.current !== external) {
      // The files were replaced: drop every editor state, edits and undo history included.
      states.current.clear();
      seenExternal.current = external;
    } else if (view.current && openPath.current)
      states.current.set(openPath.current, view.current.state);
    const text = buffersRef.current[selected] ?? current.files[selected];
    if (text === undefined) return;
    let state = states.current.get(selected);
    if (!state) {
      state = fileState(selected, text, (value) => {
        type(selected, value);
      });
      states.current.set(selected, state);
    }
    if (view.current) view.current.setState(state);
    else view.current = new EditorView({ state, parent: host.current });
    openPath.current = selected;
  }, [selected, ready, external, type]);
  useEffect(() => {
    if (session && session.files[selected] === undefined) {
      const [first] = Object.keys(session.files).sort();
      if (first) setSelected(first);
    }
  }, [session, selected]);
  useEffect(() => {
    if (view.current)
      showDiagnostics(
        view.current,
        diagnostics.filter((item) => item.path === selected),
      );
  }, [diagnostics, selected, external]);
  useEffect(() => () => view.current?.destroy(), []);

  /** Gives a file other text: the open editor shows it. */
  const showFile = useCallback(
    (path: string, text: string) => {
      edit(path, text);
      states.current.delete(path);
      if (view.current && openPath.current === path) {
        const state = fileState(path, text, (value) => {
          type(path, value);
        });
        states.current.set(path, state);
        view.current.setState(state);
      }
    },
    [edit, type],
  );
  /** A whole-file change from outside the editor, as one step. */
  const replaceFile = useCallback(
    (path: string, text: string) => {
      remember(path, text, false);
      showFile(path, text);
    },
    [remember, showFile],
  );

  // ---- The preview frame. ----
  useEffect(() => {
    if (!target || !previewBase || !frame.current) return;
    const url = `${previewBase}/${String(target.sequence)}${target.route}`;
    expected.current = routeOf(target.route);
    if (!loaded.current) {
      loaded.current = true;
      frame.current.src = url;
    } else {
      // replace(): design updates and Studio navigation add no entry to the browser history.
      frame.current.contentWindow?.location.replace(url);
    }
  }, [target, previewBase]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const message = readFrameMessage(event, frame.current?.contentWindow);
      if (!message) return;
      if (message.type === 'vibe:scroll') {
        scroll.current.set(routeOf(route), message.y);
        return;
      }
      if (message.type === 'vibe:pick-ended') {
        setPicking(false);
        return;
      }
      if (message.type === 'vibe:matched') {
        const request = matching.current.get(message.id);
        if (!request) return;
        matching.current.delete(message.id);
        request.resolve(message);
        return;
      }
      // Only the hidden frames are measured (ADR-042).
      if (message.type === 'vibe:measured' || message.type === 'vibe:unmeasured') return;
      if (message.type === 'vibe:highlighted') {
        if (highlighting.current?.id !== message.id) return;
        highlighting.current.resolve(message.count);
        highlighting.current = null;
        return;
      }
      if (message.type === 'vibe:picked') {
        setPicking(false);
        const next: ElementSelection = {
          route: routeOf(route),
          target: message.target,
          kind: message.kind,
          label: message.label,
          text: message.text,
          found: null,
          direct: [],
          inherited: [],
        };
        selectionRef.current = next;
        setSelection(next);
        // What was picked shows in the sheet; the AI panel lists it too.
        setPanel((current) => (current === 'ai' ? current : 'style'));
        setSheet(true);
        rematch();
        return;
      }
      const path = routeOf(message.path);
      pageSequence.current = message.sequence;
      const current = sessionRef.current;
      // A page loaded in the frame starts without the draft: send it again.
      if (styleDraft.current)
        frame.current?.contentWindow?.postMessage(
          { type: 'vibe:style-draft', css: styleDraft.current },
          '*',
        );
      if (expected.current === path) {
        expected.current = null;
        if (pendingScroll.current !== null) {
          frame.current?.contentWindow?.postMessage(
            { type: 'vibe:scroll-to', y: pendingScroll.current },
            '*',
          );
          pendingScroll.current = null;
        }
      } else if (path !== routeOf(route)) {
        // The writer followed a link inside the preview.
        setPast((items) => [...items, route]);
        setFuture([]);
      }
      setRoute(message.path);
      setRouteInput(message.path);
      routeRef.current = message.path;
      if (current && message.sequence === current.sequence) {
        // The page is current: answer the matches that waited for it, follow the selection.
        // A match for another route has nothing to find here.
        dropMatches((item) => item.route === path);
        for (const [id, item] of matching.current) postMatch(id, item);
        if (pickingRef.current)
          frame.current?.contentWindow?.postMessage({ type: 'vibe:pick', on: true }, '*');
        const picked = selectionRef.current;
        if (picked && picked.route === path) rematch();
        else if (picked) clearSelection();
      }
      if (current && message.sequence !== current.sequence)
        setTarget({ route: message.path, sequence: current.sequence });
      if (current && path !== current.currentRoute)
        api.navigate(current.id, path).then(
          ({ session: next }) => {
            sessionRef.current = {
              ...(sessionRef.current ?? next),
              currentRoute: next.currentRoute,
            };
          },
          () => undefined,
        );
    };
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
    };
  }, [route, rematch, clearSelection, dropMatches]);

  // Pick mode follows the toggle; the AI's run turns it off (ADR-039).
  useEffect(() => {
    if (generating) setPicking(false);
  }, [generating]);
  useEffect(() => {
    frame.current?.contentWindow?.postMessage({ type: 'vibe:pick', on: picking }, '*');
    if (!picking) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPicking(false);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [picking]);

  // A design update reloads the same route: come back to the same place in it.
  useEffect(() => {
    if (target) pendingScroll.current = scroll.current.get(routeOf(target.route)) ?? null;
  }, [target]);

  const go = (path: string) => {
    const current = sessionRef.current;
    if (!current) return;
    const normalized = path.startsWith('/') ? path : `/${path}`;
    setPast((items) => [...items, route]);
    setFuture([]);
    setTarget({ route: normalized, sequence: current.sequence });
  };
  const back = () => {
    const previous = past.at(-1);
    const current = sessionRef.current;
    if (previous === undefined || !current) return;
    setPast((items) => items.slice(0, -1));
    setFuture((items) => [route, ...items]);
    setTarget({ route: previous, sequence: current.sequence });
  };
  const forward = () => {
    const next = future[0];
    const current = sessionRef.current;
    if (next === undefined || !current) return;
    setFuture((items) => items.slice(1));
    setPast((items) => [...items, route]);
    setTarget({ route: next, sequence: current.sequence });
  };

  // ---- Revisions. ----
  const dirty = useMemo(
    () => Object.entries(buffers).some(([path, text]) => session?.files[path] !== text),
    [buffers, session],
  );
  const unsaved = Boolean(session?.unsaved) || dirty;
  const confirmDiscard = () => !unsaved || window.confirm('Discard the edits that are not saved?');
  // Leaving the page with edits that are not saved asks first.
  useEffect(() => {
    if (!unsaved) return;
    const onLeave = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener('beforeunload', onLeave);
    return () => {
      window.removeEventListener('beforeunload', onLeave);
    };
  }, [unsaved]);

  // ---- Posts that do not fit the design (ADR-042). ----
  const [fits, setFits] = useState<FitSuggestion[]>([]);
  const [dismissed, setDismissed] = useState<FitCode[]>(() => readDismissed(blogId));
  /** The suggestion whose fix shows over the design. */
  const [fixing, setFixing] = useState<FitSuggestion | null>(null);
  const fixingRef = useRef(fixing);
  fixingRef.current = fixing;
  const fitFrames = useRef<HTMLDivElement>(null);
  const fitPosts = useRef<Promise<PostToCheck[]> | null>(null);
  useEffect(() => {
    if (sessionId === undefined || sequence === undefined || !previewBase) return undefined;
    // An unfinished edit or a run: the design is not what the writer will have.
    if (generating || dirty) return undefined;
    const stop = new AbortController();
    const measure = async () => {
      const container = fitFrames.current;
      if (!container) return;
      // The session's content never changes, so the posts are asked for once.
      fitPosts.current ??= api.postsToCheck(sessionId).then(({ posts }) => posts);
      const found = await checkFit({
        container,
        previewBase,
        sequence,
        posts: await fitPosts.current,
        checkCss: async (css) => (await api.styleDraft(sessionId, css)).css,
        signal: stop.signal,
      });
      if (found) setFits(found);
    };
    const begin = () => {
      if (stop.signal.aborted || document.hidden) return;
      document.removeEventListener('visibilitychange', begin);
      measure().catch(() => {
        fitPosts.current = null;
      });
    };
    const delay = setTimeout(() => {
      document.addEventListener('visibilitychange', begin);
      begin();
    }, FIT_DELAY_MS);
    return () => {
      clearTimeout(delay);
      document.removeEventListener('visibilitychange', begin);
      stop.abort();
    };
  }, [sessionId, sequence, previewBase, generating, dirty]);
  // A fix is previewed over one design: any change of it ends the preview.
  useEffect(() => {
    if (fixingRef.current) showStyleDraft('');
    setFixing(null);
    // A redesign makes old measurements wrong at once; a small edit only until the next ones.
    if (generating) setFits([]);
  }, [sequence, generating, dirty, showStyleDraft]);
  const suggested = fits.filter(({ problem: { code } }) => !dismissed.includes(code));
  const suggestion = fixing ?? suggested[0];
  const showProblem = ({ problem: { post, screen } }: FitSuggestion) => {
    setViewport(SCREEN_VIEWPORT[screen]);
    if (routeOf(route) !== post.path) go(post.path);
  };
  const previewFix = (item: FitSuggestion) => {
    if (!item.fix) return;
    setFixing(item);
    showStyleDraft(item.fix.checked);
    showProblem(item);
  };
  const keepFix = (item: FitSuggestion) => {
    const files = { ...session?.files, ...buffersRef.current };
    const path = lastStylesheet(files);
    if (!item.fix || path === null) return;
    // The overlay stays until the page with the edit replaces it, so the preview does not flash.
    styleDraft.current = '';
    setDrafting(false);
    setFixing(null);
    setFits((items) => items.filter((other) => other !== item));
    replaceFile(path, withFix(files[path] ?? '', item.fix.css));
  };
  const dismiss = (codes: FitCode[]) => {
    setDismissed(codes);
    writeDismissed(blogId, codes);
  };

  const run = async (work: () => Promise<void>) => {
    setProblem(null);
    try {
      await work();
      await loadHistory();
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === 'draft-changed')
        setProblem('Another window changed this design. Reload the Studio to continue.');
      else fail(cause);
    }
  };
  /** Whether the design is saved now. */
  const save = async (): Promise<boolean> => {
    let done = false;
    await run(async () => {
      const current = sessionRef.current;
      if (!current) return;
      setStatus('saving');
      // The editor stays open during the save: what is typed meanwhile is a step over the new version.
      const atSave = endStep(stepsRef.current);
      keepSteps(atSave);
      const { session: saved } = await api.save(current.id, current.sequence);
      adopt(saved);
      keepSteps(stepsAfterSave(stepsRef.current, atSave, saved.baseDesignRevisionId));
      setStatus('idle');
      done = true;
    });
    return done;
  };
  /** Goes to the version saved before or after, once there is no edit left to step over. */
  const moveVersion = (action: 'undo' | 'redo') =>
    run(async () => {
      const current = sessionRef.current;
      if (!current || !confirmDiscard()) return;
      adopt((await api[action](current.id, unsaved)).session, { external: true });
      listProblems([]);
      setStatus('idle');
    });
  const ownSteps = stepsOver(steps, session?.baseDesignRevisionId ?? '');
  const move = (action: 'undo' | 'redo') => {
    const moved = action === 'undo' ? stepBack(ownSteps) : stepForward(ownSteps);
    if (!moved) {
      void moveVersion(action);
      return;
    }
    keepSteps(moved.steps);
    showFile(moved.step.path, action === 'undo' ? moved.step.before : moved.step.after);
  };
  const restore = (revision: DesignRevision) =>
    run(async () => {
      const current = sessionRef.current;
      if (!current || !confirmDiscard()) return;
      adopt((await api.restore(current.id, revision.id, unsaved)).session, { external: true });
      listProblems([]);
      setStatus('idle');
    });
  const showDiff = async (revision: DesignRevision) => {
    const current = sessionRef.current;
    if (!current) return;
    try {
      setDiff({ revision, files: (await api.diff(current.id, revision.id)).files });
    } catch (cause) {
      fail(cause);
    }
  };

  const openRule = (rule: CssRule) => {
    if (session?.files[rule.path] === undefined) return;
    setSelected(rule.path);
    openPanel('source');
    setTimeout(() => {
      if (view.current) goToLine(view.current, rule.line);
    });
  };
  const jump = (section: string) => {
    openPanel('style');
    setTimeout(() => {
      const heading = document.getElementById(section);
      heading?.scrollIntoView({ block: 'start' });
      heading
        ?.closest('section')
        ?.querySelector<HTMLButtonElement>('button:not([disabled])')
        ?.focus();
    });
  };
  const askAi = () => {
    openPanel('ai');
    setTimeout(() => {
      document.getElementById('ai-prompt')?.focus();
    });
  };

  const askAiWith = (prompt: string) => {
    openPanel('ai');
    setAiRequest((current) => ({ prompt, key: (current?.key ?? 0) + 1 }));
  };

  const openDiagnostic = (item: Pick<Diagnostic, 'path' | 'line'>) => {
    if (!item.path || session?.files[item.path] === undefined) return;
    setSelected(item.path);
    openPanel('source');
    setTimeout(() => {
      if (view.current && item.line) goToLine(view.current, item.line);
    });
  };

  if (!session)
    return (
      <div className="studio-loading" role="status">
        {problem ?? 'Opening the Studio…'}
      </div>
    );

  const errors = diagnostics.filter((item) => item.severity === 'error');
  const stylesheet = stylesheetOf(session.files);
  // A small file: read on every render, since hooks cannot follow the early return above.
  // Problems have a tab while there are some, and while it is open.
  const tabs: Panel[] = [
    ...(ai ? (['ai'] as const) : []),
    'style',
    'history',
    ...(diagnostics.length || panel === 'diagnostics' ? (['diagnostics'] as const) : []),
    'source',
  ];
  const knobs = readKnobs(buffers['manifest.json'] ?? session.files['manifest.json']);
  const saved = revisions.find((revision) => revision.id === session.baseDesignRevisionId);
  const statusText = generating
    ? 'AI is editing…'
    : status === 'applying'
      ? 'Updating preview…'
      : status === 'saving'
        ? 'Saving…'
        : status === 'invalid'
          ? `Not applied: ${String(errors.length)} error${errors.length === 1 ? '' : 's'}`
          : status === 'error'
            ? 'Something went wrong'
            : unsaved
              ? 'Unsaved changes'
              : 'Saved';
  const width = VIEWPORTS[viewport].width;
  const scope = selection?.found
    ? {
        route: selection.route,
        target: selection.target,
        label: selection.label,
        text: selection.text,
        selectors: scopeSelectors(selection),
      }
    : null;

  return (
    <div className="studio" data-sheet={sheet ? 'open' : 'closed'}>
      <header className="studio-bar">
        {homeUrl ? (
          <a className="studio-home" href={homeUrl}>
            ← <span>Dashboard</span>
          </a>
        ) : null}
        <strong className="studio-title">Studio</strong>
        <span className="studio-status" data-status={status} role="status" aria-live="polite">
          {statusText}
        </span>
        {problem ? <span className="studio-problem">{problem}</span> : null}
        <span className="studio-spacer" />
        <button
          type="button"
          onClick={() => {
            move('undo');
          }}
          disabled={
            generating ||
            status === 'saving' ||
            (!ownSteps.past.length && !session.canUndo && !unsaved)
          }
          aria-label="Undo"
          title={
            ownSteps.past.length ? 'Undo the last change' : 'Go back to the version saved before'
          }
        >
          <span className="wide">Undo</span>
          <span className="narrow">↶</span>
        </button>
        <button
          type="button"
          onClick={() => {
            move('redo');
          }}
          disabled={
            generating ||
            status === 'saving' ||
            (!ownSteps.future.length && (!session.canRedo || unsaved))
          }
          aria-label="Redo"
        >
          <span className="wide">Redo</span>
          <span className="narrow">↷</span>
        </button>
        <button
          type="button"
          className="primary"
          onClick={() => void save()}
          disabled={generating || !session.unsaved || dirty || status !== 'idle'}
        >
          Save
        </button>
        {publish ? (
          <Publish
            blogId={blogId}
            unsaved={session.unsaved}
            disabled={generating || dirty || status !== 'idle'}
            onSave={save}
          />
        ) : null}
      </header>

      <section className="studio-side">
        <nav className="studio-tabs" role="tablist">
          {tabs.map((name) => (
            <button
              key={name}
              type="button"
              role="tab"
              data-panel={name}
              aria-selected={panel === name}
              onClick={() => {
                // Again on the open tab: the phone's sheet closes. Elsewhere it is always open.
                setPanel(name);
                setSheet(panel !== name || !sheet);
              }}
            >
              {name === 'ai'
                ? 'AI'
                : name === 'style'
                  ? 'Style'
                  : name === 'source'
                    ? 'Advanced'
                    : name === 'diagnostics'
                      ? `Problems (${String(diagnostics.length)})`
                      : 'History'}
            </button>
          ))}
          <button
            type="button"
            className="studio-sheet-toggle"
            aria-expanded={sheet}
            aria-label={sheet ? 'Hide the controls' : 'Show the controls'}
            onClick={() => {
              setSheet(!sheet);
            }}
          >
            <span aria-hidden="true">{sheet ? '▾' : '▴'}</span>
          </button>
        </nav>
        {ai ? (
          <div className="studio-panel" hidden={panel !== 'ai'}>
            <AiPanel
              session={session}
              unsaved={unsaved}
              onSession={fromAgent}
              onDiagnostics={listProblems}
              onRunning={setGenerating}
              onSettled={settled}
              request={aiRequest}
              onStyleDraft={showStyleDraft}
              scope={scope}
              onClearScope={clearSelection}
              match={match}
              onHighlight={highlight}
              latest={!generating && saved?.source === 'ai' ? saved : null}
              readability={readability}
              stylesheet={stylesheet}
            />
          </div>
        ) : null}
        <div className="studio-panel" hidden={panel !== 'style'}>
          <ReadabilityCard
            report={readability}
            stylesheet={stylesheet}
            css={buffers[stylesheet] ?? session.files[stylesheet]}
            disabled={generating || status === 'saving'}
            onFix={(css) => {
              replaceFile(stylesheet, css);
            }}
            onOpen={openDiagnostic}
            {...(ai ? { onAsk: askAiWith } : {})}
          />
          {dismissed.length ? (
            <p className="studio-fit-dismissed">
              <button
                type="button"
                onClick={() => {
                  dismiss([]);
                }}
              >
                Show dismissed suggestions
              </button>
            </p>
          ) : null}
          {selection ? (
            <SelectionCard
              selection={selection}
              detail
              css={buffers[stylesheet] ?? session.files[stylesheet]}
              knobs={knobs}
              disabled={generating || status === 'saving'}
              onClear={clearSelection}
              onKnob={(css) => {
                replaceFile(stylesheet, css);
              }}
              onOpenRule={openRule}
              onJump={jump}
              {...(ai ? { onAsk: askAi } : {})}
            />
          ) : null}
          <StylePanel
            css={buffers[stylesheet] ?? session.files[stylesheet]}
            dna={dna}
            knobs={knobs}
            active={panel === 'style'}
            disabled={generating || status === 'saving'}
            onChange={(css) => {
              replaceFile(stylesheet, css);
            }}
            onOpenSource={() => {
              setSelected(stylesheet);
              openPanel('source');
            }}
            {...(ai
              ? {
                  onReconnect: () => {
                    askAiWith(RECONNECT_PROMPT);
                  },
                }
              : {})}
          />
        </div>
        <div className="studio-panel" hidden={panel !== 'source'}>
          {generating ? (
            <p className="studio-locked" role="note">
              The AI is editing these files. They are read-only until it finishes.
            </p>
          ) : null}
          <div className="studio-files">
            <p>The templates and styles behind your design. Most changes do not need them.</p>
            <label>
              File
              <select
                value={selected}
                onChange={(event) => {
                  setSelected(event.target.value);
                }}
              >
                {fileGroups(Object.keys(session.files)).map(({ folder, paths }) => (
                  <optgroup key={folder} label={folder}>
                    {paths.map((path) => (
                      <option key={path} value={path}>
                        {path}
                        {buffers[path] !== undefined && buffers[path] !== session.files[path]
                          ? ' •'
                          : ''}
                        {errors.some((item) => item.path === path) ? ' ⚠' : ''}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>
          </div>
          <div className="studio-editor" ref={host} data-file={selected} inert={generating} />
        </div>
        <div className="studio-panel" hidden={panel !== 'diagnostics'}>
          {diagnostics.length ? (
            <ul className="studio-diagnostics">
              {diagnostics.map((item, index) => (
                <li key={`${item.code}-${String(index)}`} data-severity={item.severity}>
                  <button
                    type="button"
                    onClick={() => {
                      openDiagnostic(item);
                    }}
                  >
                    <strong>{item.severity}</strong> {item.message}
                    <small>
                      {[
                        item.path,
                        item.line ? `line ${String(item.line)}` : null,
                        item.route,
                        item.code,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </small>
                    {item.excerpt ? <code>{item.excerpt}</code> : null}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="studio-empty">No problems.</p>
          )}
        </div>
        <div className="studio-panel" hidden={panel !== 'history'}>
          <History
            sessionId={session.id}
            revisions={revisions}
            currentId={session.baseDesignRevisionId}
            disabled={generating}
            diff={diff}
            onDiff={(revision) => void showDiff(revision)}
            onRestore={(revision) => void restore(revision)}
          />
        </div>
      </section>

      <section className="studio-preview">
        <div className="studio-preview-bar">
          <button type="button" onClick={back} disabled={!past.length} aria-label="Back">
            ←
          </button>
          <button type="button" onClick={forward} disabled={!future.length} aria-label="Forward">
            →
          </button>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              go(routeInput);
            }}
          >
            <input
              aria-label="Page"
              value={routeInput}
              onChange={(event) => {
                setRouteInput(event.target.value);
              }}
            />
          </form>
          <button
            type="button"
            className="studio-pick"
            aria-pressed={picking}
            disabled={generating}
            title="Click an element in the preview to see what styles it"
            onClick={() => {
              setPicking((value) => !value);
            }}
          >
            <span aria-hidden="true">⌖</span> Select
          </button>
          <span className="studio-spacer" />
          {drafting && !fixing ? (
            <span className="studio-draft-badge" role="status">
              Draft styles
            </span>
          ) : null}
          {(Object.keys(VIEWPORTS) as Viewport[]).map((name) => (
            <button
              key={name}
              type="button"
              className="studio-viewport"
              aria-pressed={viewport === name}
              onClick={() => {
                setViewport(name);
              }}
            >
              {VIEWPORTS[name].label}
            </button>
          ))}
        </div>
        {suggestion && !generating ? (
          <FitBar
            suggestion={suggestion}
            total={suggested.length}
            previewing={fixing !== null}
            disabled={dirty || status !== 'idle'}
            onPreview={() => {
              previewFix(suggestion);
            }}
            onKeep={() => {
              keepFix(suggestion);
            }}
            onDiscard={() => {
              setFixing(null);
              showStyleDraft('');
            }}
            onShow={() => {
              showProblem(suggestion);
            }}
            onDismiss={() => {
              dismiss([...dismissed, suggestion.problem.code]);
            }}
            {...(ai
              ? {
                  onAsk: () => {
                    showProblem(suggestion);
                    askAiWith(fitPrompt(suggestion.problem));
                  },
                }
              : {})}
          />
        ) : null}
        <div className="studio-stage">
          <iframe
            ref={frame}
            title="Preview"
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            style={width ? { width: `${String(width)}px` } : undefined}
            data-viewport={viewport}
          />
        </div>
        <div ref={fitFrames} className="studio-fit-frames" />
      </section>
    </div>
  );
}
