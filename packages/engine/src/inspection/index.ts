// `@vibelog/engine/inspection`: browser inspection with Playwright. A separate entry so that
// the engine itself never loads a browser library.
export { createPlaywrightInspector } from './playwright.js';
export type { PlaywrightInspectorOptions } from './playwright.js';
export { AXE_RULES } from './checks.js';
