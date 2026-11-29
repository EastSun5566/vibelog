import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type AssistantMessageEvent,
} from '@earendil-works/pi-ai';
import { describe, expect, it, vi } from 'vitest';
import { FallbackAiProvider, PiAiProvider } from '../src/adapters/ai/index.js';
import { createPartialThemeWatcher, type DesignTheme } from '../src/adapters/ai/partial-theme.js';
import { DEFAULT_DESIGN_V2 } from '../src/design/defaults-v2.js';
import { validateBlogDesignSpecV2 } from '../src/design/schema-v2.js';
import type { AiProvider } from '../src/types.js';

const night = {
  ...DEFAULT_DESIGN_V2.theme,
  appearance: 'dark' as const,
  colors: {
    background: '#111827',
    surface: '#1f2937',
    text: '#f3f4f6',
    muted: '#9ca3af',
    accent: '#7dd3fc',
    border: '#374151',
  },
  typography: {
    bodyFont: 'system-serif' as const,
    headingFont: 'system-mono' as const,
    scale: 'large' as const,
  },
};
const nightDesign = { ...DEFAULT_DESIGN_V2, theme: night };
const input = {
  blog: { title: 'Blog', description: 'Writing', author: 'Writer' },
  contentProfile: {
    postCount: 5,
    tagCount: 3,
    averageLength: 'medium' as const,
    codeUsage: 'some' as const,
    imageUsage: 'none' as const,
    mathUsage: 'none' as const,
  },
  currentDesign: DEFAULT_DESIGN_V2,
  prompt: 'A dark design for night reading',
};

/** Splits a tool call's JSON into small deltas, as a model streams it. */
function deltas(name: string, args: unknown, size = 3): AssistantMessageEvent[] {
  const text = JSON.stringify(args);
  const partial = {
    role: 'assistant',
    content: [{ type: 'toolCall', id: 'call', name, arguments: {} }],
  } as unknown as Extract<AssistantMessageEvent, { type: 'toolcall_delta' }>['partial'];
  const events: AssistantMessageEvent[] = [];
  for (let index = 0; index < text.length; index += size)
    events.push({
      type: 'toolcall_delta',
      contentIndex: 0,
      delta: text.slice(index, index + size),
      partial,
    });
  return events;
}

describe('partial themes while the AI writes', () => {
  it('reports only valid, changed themes and ends on the final one', () => {
    const report = vi.fn<(theme: DesignTheme) => void>();
    const watch = createPartialThemeWatcher(DEFAULT_DESIGN_V2, report);
    for (const event of deltas('propose_design', nightDesign)) watch(event);
    expect(report).toHaveBeenCalled();
    // Never a half-written color or font, and never a background without contrasting text.
    for (const [theme] of report.mock.calls)
      expect(() => validateBlogDesignSpecV2({ ...DEFAULT_DESIGN_V2, theme })).not.toThrow();
    expect(report.mock.calls.at(-1)?.[0]).toEqual(night);
    const shown = report.mock.calls.map(([theme]) => JSON.stringify(theme));
    expect(new Set(shown).size).toBe(shown.length);
  });

  it('shows a refinement once its theme patches are complete', () => {
    const report = vi.fn<(theme: DesignTheme) => void>();
    const watch = createPartialThemeWatcher(DEFAULT_DESIGN_V2, report);
    const patches = [
      { op: 'replace', path: '/theme/layout/radius', value: 'round' },
      { op: 'replace', path: '/theme/typography/bodyFont', value: 'system-serif' },
      { op: 'replace', path: '/description', value: 'Softer and bookish' },
    ];
    for (const event of deltas('refine_design', { patches })) watch(event);
    expect(report.mock.calls.at(-1)?.[0]).toEqual({
      ...DEFAULT_DESIGN_V2.theme,
      layout: { ...DEFAULT_DESIGN_V2.theme.layout, radius: 'round' },
      typography: { ...DEFAULT_DESIGN_V2.theme.typography, bodyFont: 'system-serif' },
    });
  });

  it('shows a single-patch tweak once the tool call is complete', () => {
    const report = vi.fn<(theme: DesignTheme) => void>();
    const watch = createPartialThemeWatcher(DEFAULT_DESIGN_V2, report);
    const args = { patches: [{ op: 'replace', path: '/theme/colors/accent', value: '#9f1239' }] };
    for (const event of deltas('refine_design', args)) watch(event);
    // The only patch could still be half written while streaming, so nothing shows yet.
    expect(report).not.toHaveBeenCalled();
    watch({
      type: 'toolcall_end',
      contentIndex: 0,
      toolCall: { type: 'toolCall', id: 'call', name: 'refine_design', arguments: args },
      partial: { role: 'assistant', content: [] },
    } as unknown as AssistantMessageEvent);
    expect(report.mock.calls.at(-1)?.[0].colors.accent).toBe('#9f1239');
  });

  it('keeps generating when showing a theme fails', () => {
    const watch = createPartialThemeWatcher(DEFAULT_DESIGN_V2, () => {
      throw new Error('preview store is down');
    });
    expect(() => {
      for (const event of deltas('propose_design', nightDesign)) watch(event);
    }).not.toThrow();
  });

  it('streams a real provider call and still returns the validated design', async () => {
    const faux = fauxProvider({
      provider: 'test',
      models: [{ id: 'model' }],
      tokenSize: { min: 2, max: 4 },
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('propose_design', nightDesign), { stopReason: 'toolUse' }),
    ]);
    const onPartialTheme = vi.fn<(theme: DesignTheme) => void>();
    const design = await new PiAiProvider('test', 'model', models).generate(input, {
      sessionId: 'op',
      onPartialTheme,
    });
    expect(design.theme).toEqual(night);
    expect(onPartialTheme.mock.calls.at(-1)?.[0]).toEqual(night);
  });

  it('shows only the first hedged model that reports a theme', async () => {
    const first = night;
    const second = { ...night, typography: { ...night.typography, scale: 'compact' as const } };
    const fake = (theme: DesignTheme, delayMs: number): AiProvider => ({
      name: 'test',
      modelId: `model-${String(delayMs)}`,
      generate: async (_input, context) => {
        context?.onPartialTheme?.(theme);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return { ...DEFAULT_DESIGN_V2, theme };
      },
    });
    const leaderModel = fake(first, 40);
    const hedgeModel = fake(second, 5);
    const provider = new FallbackAiProvider(
      'test',
      'model-40',
      ['model-5'],
      (_name, id) => (id === 'model-40' ? leaderModel : hedgeModel),
      1_000,
      1,
    );
    const onPartialTheme = vi.fn<(theme: DesignTheme) => void>();
    const design = await provider.generate(input, { sessionId: 'op', onPartialTheme });
    // The faster hedge wins, but the preview only ever showed the leader's theme.
    expect(design.theme).toEqual(second);
    expect(onPartialTheme.mock.calls.map(([theme]) => theme)).toEqual([first]);
  });
});
