export { createPreviewApp } from './preview-app.js';
export type { PreviewAppOptions } from './preview-app.js';
export { createStudioApp } from './studio-app.js';
export type { StudioAppOptions, StudioUser } from './studio-app.js';

import { fileURLToPath } from 'node:url';
/**
 * The built client (`studio.js`, `studio.css`) for `createStudioApp`'s `clientDir`. It resolves
 * from the built app (`dist/studio`) and from the sources (`src/studio`) alike.
 */
export const STUDIO_CLIENT_DIR = fileURLToPath(
  new URL('../../dist/studio-client/', import.meta.url),
);
