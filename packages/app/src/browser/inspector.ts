import type { ClientRoot } from './dom.js';

/**
 * The editor's right-hand inspector: tabs for Content / Design / Publish, a toggle that hides the
 * panel so the preview gets the full width, a preview width switcher, and expanded sections that
 * survive reloads. Without JavaScript none of this renders and every section stays visible.
 */
const STORAGE_KEY = 'vibelog:editor';
type Tab = 'content' | 'appearance' | 'publish';
type Width = 'desktop' | 'tablet' | 'mobile';
interface InspectorState {
  tab?: Tab;
  open?: boolean;
  width?: Width;
  disclosures?: string[];
}
const TABS: readonly Tab[] = ['content', 'appearance', 'publish'];
const WIDTHS: readonly Width[] = ['desktop', 'tablet', 'mobile'];
// Opening the danger zone should always be a deliberate click on this page view.
const UNSAVED_DISCLOSURES = new Set(['danger-zone']);

function readState(): InspectorState {
  try {
    const value = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as InspectorState;
    return typeof value === 'object' && value !== null ? value : {};
  } catch {
    return {};
  }
}
function writeState(patch: InspectorState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...readState(), ...patch }));
  } catch {
    // Storage can be blocked; the editor still works for this page view.
  }
}

const typing = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || target.matches('input, textarea, select'));

export function initializeInspector(root: ClientRoot = document): void {
  const editor =
    root instanceof HTMLElement && root.matches('[data-editor-root]')
      ? root
      : root.querySelector<HTMLElement>('[data-editor-root]');
  const controls = editor?.querySelector<HTMLElement>('#blog-controls');
  const tablist = controls?.querySelector<HTMLElement>('[data-inspector-tabs]');
  if (!editor || !controls || !tablist) return;
  const state = readState();
  const tabs = [...tablist.querySelectorAll<HTMLButtonElement>('[data-tab]')];
  const panels = [...controls.querySelectorAll<HTMLElement>(':scope > [data-tab-panel]')];

  const selectTab = (tab: Tab, focus = false) => {
    for (const button of tabs) {
      const selected = button.dataset.tab === tab;
      button.setAttribute('aria-selected', String(selected));
      button.tabIndex = selected ? 0 : -1;
      if (selected && focus) button.focus();
    }
    for (const panel of panels) panel.hidden = panel.dataset.tabPanel !== tab;
    controls.dataset.activeTab = tab;
  };
  const initialTab =
    state.tab && TABS.includes(state.tab) ? state.tab : (controls.dataset.defaultTab as Tab);
  tablist.hidden = false;
  editor.dataset.tabs = 'ready';
  selectTab(TABS.includes(initialTab) ? initialTab : 'appearance');
  // A link or URL to a section (#content, #appearance, #publish) shows that section's tab.
  const hashTab = location.hash.slice(1) as Tab;
  if (TABS.includes(hashTab)) selectTab(hashTab);
  editor.addEventListener('click', (event) => {
    const link = (event.target as Element | null)?.closest<HTMLAnchorElement>('a[href^="#"]');
    const tab = link?.getAttribute('href')?.slice(1) as Tab | undefined;
    if (!tab || !TABS.includes(tab)) return;
    selectTab(tab);
    writeState({ tab });
  });
  tablist.addEventListener('click', (event) => {
    const button = (event.target as Element | null)?.closest<HTMLButtonElement>('[data-tab]');
    const tab = button?.dataset.tab as Tab | undefined;
    if (!tab) return;
    selectTab(tab);
    writeState({ tab });
  });
  // Arrow keys move between tabs, as the ARIA tabs pattern expects.
  tablist.addEventListener('keydown', (event) => {
    const current = tabs.findIndex((button) => button.getAttribute('aria-selected') === 'true');
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (!step && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? tabs.length - 1
          : (current + step + tabs.length) % tabs.length;
    const tab = tabs[next]?.dataset.tab as Tab | undefined;
    if (!tab) return;
    selectTab(tab, true);
    writeState({ tab });
  });
  // An operation that reports into a hidden tab (for example a sync started elsewhere) shows it.
  for (const panel of panels)
    if (panel.querySelector('[data-operation-feedback]:not([data-state="idle"])'))
      selectTab(panel.dataset.tabPanel as Tab);

  const toggle = editor.querySelector<HTMLButtonElement>('[data-inspector-toggle]');
  const setOpen = (open: boolean) => {
    editor.dataset.inspector = open ? 'open' : 'closed';
    controls.hidden = !open;
    if (toggle) {
      toggle.setAttribute('aria-expanded', String(open));
      toggle.textContent = open ? 'Hide panel' : 'Show panel';
    }
  };
  if (toggle) {
    toggle.hidden = false;
    setOpen(state.open !== false);
    toggle.addEventListener('click', () => {
      const open = editor.dataset.inspector !== 'open';
      setOpen(open);
      writeState({ open });
    });
  }

  const frame = editor.querySelector<HTMLElement>('[data-preview-frame]');
  const widths = editor.querySelector<HTMLElement>('[data-preview-widths]');
  const setWidth = (width: Width) => {
    if (frame) frame.dataset.width = width;
    for (const button of widths?.querySelectorAll<HTMLButtonElement>('[data-preview-width]') ?? [])
      button.setAttribute('aria-pressed', String(button.dataset.previewWidth === width));
  };
  if (frame && widths && frame.querySelector('iframe')) {
    widths.hidden = false;
    setWidth(state.width && WIDTHS.includes(state.width) ? state.width : 'desktop');
    widths.addEventListener('click', (event) => {
      const width = (event.target as Element | null)?.closest<HTMLElement>('[data-preview-width]')
        ?.dataset.previewWidth as Width | undefined;
      if (!width) return;
      setWidth(width);
      writeState({ width });
    });
  }

  // Expanded sections are remembered across reloads, not only across in-page refreshes.
  const disclosures = [
    ...controls.querySelectorAll<HTMLDetailsElement>('details[data-disclosure-key]'),
  ];
  for (const key of state.disclosures ?? [])
    if (!UNSAVED_DISCLOSURES.has(key))
      disclosures.find((item) => item.dataset.disclosureKey === key)?.setAttribute('open', '');
  for (const item of disclosures)
    item.addEventListener('toggle', () => {
      writeState({
        disclosures: disclosures
          .filter(
            (entry) => entry.open && !UNSAVED_DISCLOSURES.has(entry.dataset.disclosureKey ?? ''),
          )
          .map((entry) => entry.dataset.disclosureKey ?? ''),
      });
    });
}

/** The panel shortcut is bound once for the page, since the editor root is replaced on refresh. */
export function bindInspectorShortcut(): void {
  document.addEventListener('keydown', (event) => {
    if (event.key !== '\\' || event.metaKey || event.ctrlKey || event.altKey) return;
    if (typing(event.target)) return;
    const toggle = document.querySelector<HTMLButtonElement>(
      '[data-inspector-toggle]:not([hidden])',
    );
    // On narrow screens CSS hides the toggle; the shortcut must not change a state nobody sees.
    if (!toggle || toggle.getClientRects().length === 0) return;
    event.preventDefault();
    toggle.click();
  });
}
