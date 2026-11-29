import { parseStreamingJson, type AssistantMessageEvent } from '@earendil-works/pi-ai';
import { applyDesignPatchV2 } from '../../design/patch-v2.js';
import { validateBlogDesignSpecV2, type BlogDesignSpecV2 } from '../../design/schema-v2.js';
import { refineDesignToolV2 } from './tool-v2.js';

export type DesignTheme = BlogDesignSpecV2['theme'];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function mergeTheme(base: unknown, update: unknown): unknown {
  if (!isRecord(base) || !isRecord(update)) return update;
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(update)) merged[key] = mergeTheme(base[key], value);
  return merged;
}

/**
 * Watches a streaming design tool call and reports the theme (colors, fonts, scale, spacing)
 * as soon as it is usable, before the rest of the design arrives. The stream's text is parsed
 * best-effort, so a value can be cut off mid-way ("#3a", "system-se"); a theme is reported only
 * when the whole design with that theme validates, contrast included, and only when it changed.
 * Partial themes are for display: the validated final design stays the source of truth.
 */
export function createPartialThemeWatcher(
  current: BlogDesignSpecV2,
  report: (theme: DesignTheme) => void,
): (event: AssistantMessageEvent) => void {
  const buffers = new Map<number, string>();
  let last = JSON.stringify(current.theme);
  const consider = (theme: unknown) => {
    let usable: DesignTheme;
    try {
      usable = validateBlogDesignSpecV2({
        ...current,
        theme: mergeTheme(current.theme, theme),
      }).theme;
    } catch {
      // Not usable yet: a value is still being written, or the colors don't contrast yet.
      return;
    }
    const key = JSON.stringify(usable);
    if (key === last) return;
    last = key;
    try {
      report(usable);
    } catch {
      // Showing a preview must never break the generation itself.
    }
  };
  const show = (name: string | undefined, args: Record<string, unknown>, complete: boolean) => {
    if (name === refineDesignToolV2.name) {
      // While streaming, the last patch may still be half written; once the call is complete,
      // every patch is, so a single-patch tweak (one color) shows too.
      const patches = Array.isArray(args.patches)
        ? complete
          ? args.patches
          : args.patches.slice(0, -1)
        : [];
      const themePatches = patches.filter(
        (patch) =>
          isRecord(patch) && typeof patch.path === 'string' && patch.path.startsWith('/theme/'),
      );
      if (themePatches.length === 0) return;
      try {
        consider(applyDesignPatchV2(current, themePatches).theme);
      } catch {
        // A patch that doesn't apply yet is skipped like an unfinished value.
      }
      return;
    }
    if (isRecord(args.theme)) consider(args.theme);
  };
  return (event) => {
    if (event.type === 'toolcall_end') {
      show(event.toolCall.name, event.toolCall.arguments, true);
      return;
    }
    if (event.type !== 'toolcall_delta') return;
    const text = (buffers.get(event.contentIndex) ?? '') + event.delta;
    buffers.set(event.contentIndex, text);
    const block = event.partial.content[event.contentIndex];
    show(block?.type === 'toolCall' ? block.name : undefined, parseStreamingJson(text), false);
  };
}
