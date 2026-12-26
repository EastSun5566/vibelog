import type { ApiPayload } from './api.js';

export type ClientRoot = Document | Element;
export type InitializeEditor = (root: ClientRoot) => void;

interface EditorState {
  scrollX: number;
  scrollY: number;
  disclosures: string[];
  focusKey?: string;
  sectionId?: string;
}

export interface EditorDom {
  announce(message: string): void;
  feedbackStatus(root: ClientRoot, trigger?: HTMLElement | null): HTMLElement | null;
  /** Resolves to false when `keep`, asked once the new page is here, kept the page as it is. */
  refreshEditor(
    successUrl?: string,
    trigger?: HTMLElement | null,
    existingResponse?: Response,
    keep?: () => boolean,
  ): Promise<boolean>;
  showStatus(node: HTMLElement | null, message: string, state?: string): void;
  updateProgress(statusNode: HTMLElement | null, progress?: ApiPayload['progress']): void;
}

/** The dashboard's in-place refresh after a form or an operation finishes. */
export function createEditorDom(initializeEditor: InitializeEditor): EditorDom {
  const showStatus = (node: HTMLElement | null, message: string, state = 'running') => {
    if (!node) return;
    node.textContent = message;
    const feedback = node.closest<HTMLElement>('[data-operation-feedback]');
    if (feedback) feedback.dataset.state = message ? state : 'idle';
    if (state === 'failed') node.dataset.variant = 'destructive';
    else delete node.dataset.variant;
    if (state === 'failed') node.focus();
  };
  const feedbackStatus = (root: ClientRoot, trigger?: HTMLElement | null) => {
    const key = trigger?.dataset.feedbackTarget;
    const feedback = key
      ? root.querySelector<HTMLElement>(`[data-feedback-slot="${CSS.escape(key)}"]`)
      : root.querySelector<HTMLElement>('[data-operation-feedback]');
    return feedback?.querySelector<HTMLElement>('[data-operation-status]') ?? null;
  };
  const updateProgress = (
    statusNode: HTMLElement | null,
    progress: ApiPayload['progress'] = { kind: 'indeterminate' },
  ) => {
    // The page a new blog is built on lists the steps instead of a bar.
    for (const steps of document.querySelectorAll('[data-setup-steps]'))
      for (const [index, step] of [...steps.children].entries()) {
        const value = progress?.value ?? 0;
        step.setAttribute(
          'data-state',
          index < value ? 'done' : index === value ? 'current' : 'todo',
        );
      }
    const node = statusNode
      ?.closest('[data-operation-feedback]')
      ?.querySelector('[data-operation-progress]');
    if (!(node instanceof HTMLProgressElement)) return;
    const determinate =
      progress?.kind === 'determinate' &&
      Number.isFinite(progress.value) &&
      Number.isFinite(progress.max) &&
      (progress.max ?? 0) > 0;
    node.hidden = !determinate;
    if (determinate) {
      node.max = progress?.max ?? 1;
      node.value = Math.min(node.max, Math.max(0, progress?.value ?? 0));
    } else {
      node.removeAttribute('value');
    }
  };
  const announce = (message: string) => {
    const node = document.querySelector<HTMLElement>('[data-page-status]');
    if (node) node.textContent = message;
  };
  const editorTargetUrl = (value = '/dashboard') => {
    const url = new URL(value, location.origin);
    if (url.origin !== location.origin || url.pathname !== '/dashboard')
      return new URL('/dashboard', location.origin);
    return url;
  };
  const captureEditorState = (trigger?: HTMLElement | null): EditorState => ({
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    disclosures: [...document.querySelectorAll<HTMLElement>('details[data-disclosure-key][open]')]
      .map((item) => item.dataset.disclosureKey)
      .filter((key): key is string => Boolean(key)),
    focusKey: trigger?.dataset.focusKey,
    sectionId: trigger?.closest<HTMLElement>('.workflow-section')?.id,
  });
  const replaceEditor = (html: string, state: EditorState) => {
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    const incoming = parsed.querySelector<HTMLElement>('[data-editor-root]');
    const current = document.querySelector<HTMLElement>('[data-editor-root]');
    if (!incoming || !current) throw new Error('Could not refresh the editor');
    current.replaceWith(incoming);
    for (const key of state.disclosures)
      incoming
        .querySelector<HTMLElement>(`details[data-disclosure-key="${CSS.escape(key)}"]`)
        ?.setAttribute('open', '');
    initializeEditor(incoming);
    requestAnimationFrame(() => {
      window.scrollTo(state.scrollX, state.scrollY);
      const preferred = state.focusKey
        ? incoming.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(state.focusKey)}"]`)
        : null;
      const heading = state.sectionId
        ? incoming.querySelector<HTMLElement>(`#${CSS.escape(state.sectionId)} h2`)
        : null;
      const target = preferred && !preferred.matches(':disabled') ? preferred : heading;
      if (target) {
        if (!target.hasAttribute('tabindex') && target === heading)
          target.setAttribute('tabindex', '-1');
        target.focus({ preventScroll: true });
      }
    });
    announce('Editor updated.');
  };
  const refreshEditor = async (
    successUrl = '/dashboard',
    trigger?: HTMLElement | null,
    existingResponse?: Response,
    keep: () => boolean = () => false,
  ) => {
    const state = captureEditorState(trigger);
    try {
      const response =
        existingResponse ??
        (await fetch(editorTargetUrl(successUrl), {
          headers: { accept: 'text/html' },
          credentials: 'same-origin',
        }));
      if (!response.ok || new URL(response.url).pathname !== '/dashboard')
        throw new Error('Could not refresh the editor');
      const html = await response.text();
      if (keep()) return false;
      replaceEditor(html, state);
    } catch {
      if (keep()) return false;
      window.location.assign(editorTargetUrl(successUrl));
    }
    return true;
  };
  return {
    announce,
    feedbackStatus,
    refreshEditor,
    showStatus,
    updateProgress,
  };
}
