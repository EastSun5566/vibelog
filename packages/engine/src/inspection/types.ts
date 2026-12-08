import type { PreviewSource } from '../preview/session.js';
import type { Diagnostic } from '../shared/diagnostics.js';

export interface Viewport {
  width: number;
  height: number;
}

/** Mobile, tablet and desktop (spec §17). */
export const DEFAULT_VIEWPORTS: readonly Viewport[] = [
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1440, height: 900 },
];

export interface InspectPreviewInput {
  routes: string[];
  viewports: Viewport[];
  /** Take screenshots, at most this many (viewport-sized JPEGs, in route and viewport order). */
  screenshots?: number;
}

export interface PageMetrics {
  /** The document's scroll width in CSS pixels. */
  documentWidth: number;
  viewportWidth: number;
  nodeCount: number;
  brokenImageCount: number;
}

export interface InspectedPage {
  route: string;
  viewport: Viewport;
  status: number;
  metrics: PageMetrics;
  diagnostics: Diagnostic[];
  durationMs: number;
}

export interface Screenshot {
  id: string;
  route: string;
  viewport: Viewport;
  mimeType: 'image/jpeg';
  /** Base64. */
  data: string;
  bytes: number;
}

export interface InspectionResult {
  /** The workspace hash of the inspected design. */
  previewRevision: string;
  sequence: number;
  /** Every page's diagnostics; each has `route` and names the viewport width in its message. */
  diagnostics: Diagnostic[];
  pages: InspectedPage[];
  screenshots: Screenshot[];
  /** Requests the browser made to anything but the preview, refused. */
  blockedRequests: string[];
  durationMs: number;
}

/**
 * Renders a preview in a real browser and reports what static validation cannot see: layout,
 * accessibility, broken images, console errors. A port: the engine stays browser-free, and
 * `@vibelog/engine/inspection` has the Playwright implementation.
 */
export interface Inspector {
  inspect(
    source: PreviewSource,
    input: InspectPreviewInput,
    options?: { signal?: AbortSignal },
  ): Promise<InspectionResult>;
  close(): Promise<void>;
}
