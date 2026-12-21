import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxProviderHandle,
  type FauxResponseStep,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { createAgentModel, type AgentModel } from '../agent/model.js';
import { formatPatch } from '../agent/patch.js';

/**
 * A model that answers with scripted steps (pi-ai's faux provider): deterministic generations
 * for tests, the browser test and the local Studio without an API key. Never a real model.
 */
export function scriptedAgentModel(
  steps: FauxResponseStep[],
  options: { tokensPerSecond?: number } = {},
): AgentModel & { faux: FauxProviderHandle } {
  const faux = fauxProvider({
    provider: 'scripted',
    models: [{ id: 'scripted-designer' }],
    ...(options.tokensPerSecond ? { tokensPerSecond: options.tokensPerSecond } : {}),
  });
  faux.setResponses(steps);
  const models = createModels();
  models.setProvider(faux.provider);
  return { ...createAgentModel('scripted', 'scripted-designer', models), faux };
}

/** The JSON of the newest tool result in a request, e.g. to read the workspace sequence. */
export function lastToolResult(context: TranscriptContext): Record<string, unknown> | null {
  for (let index = context.messages.length - 1; index >= 0; index -= 1) {
    const message = context.messages[index];
    if (message?.role !== 'toolResult') continue;
    const block = message.content.find((item) => item.type === 'text');
    try {
      return block && 'text' in block ? (JSON.parse(block.text) as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** A file of the design as the first message inlined it, or null when it was not inlined. */
export function inlinedFile(context: TranscriptContext, path: string): string | null {
  for (const message of context.messages) {
    if (message.role !== 'user' || typeof message.content !== 'string') continue;
    const start = message.content.indexOf(`\n--- ${path}\n`);
    if (start === -1) continue;
    const rest = message.content.slice(start + path.length + 6);
    const end = rest.indexOf('\n--- ');
    return end === -1 ? rest : rest.slice(0, end);
  }
  return null;
}

/** The workspace sequence the newest tool result reported, or the one in the first message. */
export function currentSequence(context: TranscriptContext): number {
  const result = lastToolResult(context);
  if (typeof result?.sequence === 'number') return result.sequence;
  for (const message of context.messages) {
    if (message.role !== 'user') continue;
    const text = typeof message.content === 'string' ? message.content : '';
    const match = /workspace is at sequence (\d+)/u.exec(text);
    if (match) return Number(match[1]);
  }
  return 0;
}

const THEME = 'styles/theme.css';

const EDITORIAL_CSS = `
/* Editorial front page */
.masthead { padding-block: 3rem 2rem; margin-block-end: 2rem; border-block-end: 3px double var(--text); text-align: center; }
.masthead h1 { margin: 0.2em 0; font-size: clamp(2.4rem, 6vw, var(--masthead-size)); letter-spacing: -0.02em; line-height: 1.1; }
.masthead-kicker { margin: 0; color: var(--muted); font-size: 0.8rem; letter-spacing: 0.2em; text-transform: uppercase; }
.masthead-description { margin: 0; color: var(--muted); font-style: italic; }
.front-page { display: grid; gap: 2rem; grid-template-columns: repeat(auto-fill, minmax(min(100%, 18rem), 1fr)); }
.front-page .post-card { margin: 0; }
.front-page .post-card:first-of-type { grid-column: 1 / -1; padding-block-end: 1.5rem; border-block-end: 1px solid var(--border); }
.front-page .post-card:first-of-type .post-card-title { font-size: clamp(1.8rem, 4vw, 2.6rem); }
`;

const EDITORIAL_HOME = `<section class="masthead">
  <p class="masthead-kicker">{{ text.posts }}</p>
  <h1>{{ site.title }}</h1>
  {% if site.description != blank %}<p class="masthead-description">{{ site.description }}</p>{% endif %}
</section>
<section class="front-page" aria-labelledby="latest-heading">
  <h2 id="latest-heading" class="visually-hidden">{{ text.posts }}</h2>
  {% for post in posts %}
    {% render 'components/post-card.liquid', post: post %}
  {% endfor %}
</section>
<vibe-pagination></vibe-pagination>
`;

/** The knob the editorial redesign offers for its masthead (ADR-038). */
export const MASTHEAD_KNOB = {
  label: 'Masthead size',
  token: '--masthead-size',
  min: 2.4,
  max: 5,
  step: 0.2,
  unit: 'rem',
} as const;

/** The next steps the editorial redesign offers when it is done (ADR-038). */
export const EDITORIAL_NEXT_STEPS = [
  { label: 'Quieter masthead', prompt: 'Make the masthead smaller and less bold.' },
  {
    label: 'Serif headings only',
    prompt: 'Use the serif only for headings, and a sans for body text.',
  },
  { label: 'Wider lead story', prompt: 'Give the lead story a wider image and a larger excerpt.' },
];

/**
 * A two-step "editorial" redesign of the bundled default design, the way a real agent is asked
 * to work: read, a small palette change first, then the structural change with a knob for the
 * masthead, then a summary with next steps.
 */
export function editorialRedesignSteps(): FauxResponseStep[] {
  let theme = '';
  return [
    fauxAssistantMessage(
      [
        fauxText('Let me look at the current styles first.'),
        fauxToolCall('read_file', { path: THEME }),
      ],
      { stopReason: 'toolUse' },
    ),
    (context) => {
      const read = lastToolResult(context);
      const original = typeof read?.content === 'string' ? read.content : '';
      theme = original
        .replace('--background: #ffffff;', '--background: #f6f1e7;')
        .replace('--surface: #f7f7f5;', '--surface: #efe7d8;')
        .replace('--text: #1f2328;', '--text: #22201c;')
        .replace('--accent: #075985;', '--accent: #9a3412;')
        .replace(
          /--font-body: [^;]+;/u,
          '--font-body: Georgia, "Noto Serif TC", "Songti TC", serif;',
        );
      return fauxAssistantMessage(
        [
          fauxText('First, a warmer paper palette and serif type.'),
          fauxToolCall('apply_changes', {
            expectedSequence: currentSequence(context),
            patch: formatPatch([{ type: 'write', path: THEME, content: theme }]),
          }),
        ],
        { stopReason: 'toolUse' },
      );
    },
    (context) => {
      // The knob needs the manifest, which the first message has for a design of this size.
      const manifest = inlinedFile(context, 'manifest.json');
      const knobs = manifest
        ? [
            {
              type: 'write' as const,
              path: 'manifest.json',
              content: `${JSON.stringify({ ...(JSON.parse(manifest) as object), knobs: [MASTHEAD_KNOB] }, null, 2)}\n`,
            },
          ]
        : [];
      const root = theme.replace(':root {', ':root {\n  --masthead-size: 3.6rem;');
      return fauxAssistantMessage(
        [
          fauxText('Now an editorial front page with a lead story.'),
          fauxToolCall('apply_changes', {
            expectedSequence: currentSequence(context),
            patch: formatPatch([
              { type: 'write', path: 'templates/home.liquid', content: EDITORIAL_HOME },
              { type: 'write', path: THEME, content: `${root}${EDITORIAL_CSS}` },
              ...knobs,
            ]),
          }),
        ],
        { stopReason: 'toolUse' },
      );
    },
    fauxAssistantMessage(
      [
        fauxText(
          'The blog now has a warm paper palette, serif type and an editorial front page with the newest post as the lead.',
        ),
        fauxToolCall('suggest_next', { suggestions: EDITORIAL_NEXT_STEPS }),
      ],
      { stopReason: 'toolUse' },
    ),
  ];
}
