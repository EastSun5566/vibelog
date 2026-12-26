import { readPayload } from './api.js';
import type { EditorDom } from './dom.js';
import { follow } from './operations.js';

/** The writer changed something here that is not saved, so the page must not be replaced. */
function hasEdits(root: HTMLElement): boolean {
  return [
    ...root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
      'input:not([type="hidden"]), textarea, select',
    ),
  ].some((control) => {
    if (control instanceof HTMLSelectElement)
      return [...control.options].some((option) => option.selected !== option.defaultSelected);
    if (control instanceof HTMLInputElement && control.type === 'checkbox')
      return control.checked !== control.defaultChecked;
    return control.value !== control.defaultValue;
  });
}

/** Keeps the page's actions still while the draft changes under them; returns the way back. */
function lockActions(root: HTMLElement): () => void {
  const buttons = [
    ...root.querySelectorAll<HTMLButtonElement>('form[data-operation] button[type="submit"]'),
  ].filter((button) => !button.disabled);
  for (const button of buttons) button.disabled = true;
  return () => {
    for (const button of buttons) button.disabled = false;
  };
}

async function check(dom: EditorDom): Promise<void> {
  const root = document.querySelector<HTMLElement>('[data-editor-root]');
  const form = root?.querySelector<HTMLFormElement>('form[data-auto-check]');
  const synced = root?.querySelector<HTMLElement>('[data-synced]');
  const note = root?.querySelector<HTMLElement>('[data-check-note]');
  const url = form?.dataset.autoCheck;
  if (!root || !form || !synced || !note || !url) return;
  if (hasEdits(root) || root.querySelector('form[aria-busy="true"]')) return;
  const say = (text: string) => {
    note.textContent = text;
    synced.hidden = text !== '';
  };
  let unlock: () => void = () => undefined;
  say('checking for changes…');
  try {
    const response = await fetch(url, {
      method: 'POST',
      body: new FormData(form),
      headers: { accept: 'application/json' },
      credentials: 'same-origin',
    });
    const payload = await readPayload(response);
    if (!response.ok || !payload.pollUrl) {
      say(response.ok && payload.status === 'unchanged' ? 'up to date' : '');
      return;
    }
    say('getting your changes…');
    unlock = lockActions(root);
    const status = await follow(payload.pollUrl);
    const focused = document.activeElement;
    const refreshed = await dom.refreshEditor(
      '/dashboard',
      focused instanceof HTMLElement && root.contains(focused) ? focused : null,
      undefined,
      () => !root.isConnected || hasEdits(root),
    );
    if (!refreshed) {
      // Replaced meanwhile, by a form the writer sent: that page is already new.
      if (!root.isConnected) return;
      unlock();
      say(
        status === 'succeeded'
          ? 'your draft has changes from HackMD. Reload this page when you finish your edits.'
          : '',
      );
      return;
    }
    if (status === 'succeeded') dom.announce('Your draft has the latest from HackMD.');
  } catch {
    // A check nobody asked for fails quietly; "Sync now" says what is wrong.
    unlock();
    say('');
  }
}

/**
 * Looks at HackMD when the dashboard opens and when the writer comes back to its tab, so a new or
 * edited note is in the draft without "Sync now". The server decides how often it really asks.
 */
export function initializeFreshness(dom: EditorDom): void {
  let running = false;
  const run = () => {
    if (running || document.hidden) return;
    running = true;
    void check(dom).finally(() => {
      running = false;
    });
  };
  document.addEventListener('visibilitychange', run);
  run();
}
