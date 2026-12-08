import type { ClientRoot } from './dom.js';

/**
 * Remembers which dashboard sections are expanded across reloads. Without JavaScript, or with
 * storage blocked, sections start as the page renders them.
 */
const STORAGE_KEY = 'vibelog:dashboard-disclosures';
// Opening the danger zone should always be a deliberate click on this page view.
const UNSAVED = new Set(['danger-zone']);

function saved(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(value)
      ? value.filter((key): key is string => typeof key === 'string')
      : [];
  } catch {
    return [];
  }
}

export function initializeDisclosures(root: ClientRoot = document): void {
  const disclosures = [
    ...root.querySelectorAll<HTMLDetailsElement>('details[data-disclosure-key]'),
  ];
  for (const key of saved())
    if (!UNSAVED.has(key))
      disclosures.find((item) => item.dataset.disclosureKey === key)?.setAttribute('open', '');
  for (const item of disclosures)
    item.addEventListener('toggle', () => {
      const open = [
        ...document.querySelectorAll<HTMLDetailsElement>('details[data-disclosure-key][open]'),
      ]
        .map((entry) => entry.dataset.disclosureKey ?? '')
        .filter((key) => key && !UNSAVED.has(key));
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(open));
      } catch {
        // Storage can be blocked; the dashboard still works for this page view.
      }
    });
}
