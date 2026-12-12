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
  options: { tokensPerSecond?: number; images?: boolean } = {},
): AgentModel & { faux: FauxProviderHandle } {
  const faux = fauxProvider({
    provider: 'scripted',
    models: [
      {
        id: 'scripted-designer',
        input: options.images === false ? ['text'] : ['text', 'image'],
      },
    ],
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

/** The text of the newest user message, e.g. the platform's inspection report. */
export function lastUserText(context: TranscriptContext): string {
  for (let index = context.messages.length - 1; index >= 0; index -= 1) {
    const message = context.messages[index];
    if (message?.role !== 'user') continue;
    if (typeof message.content === 'string') return message.content;
    return message.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
  }
  return '';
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
.masthead h1 { margin: 0.2em 0; font-size: clamp(2.4rem, 6vw, 4.2rem); letter-spacing: -0.02em; line-height: 1.1; }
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

/**
 * A two-step "editorial" redesign of the bundled default design, the way a real agent is asked
 * to work: read, a small palette change first, then the structural change, then a summary.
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
    (context) =>
      fauxAssistantMessage(
        [
          fauxText('Now an editorial front page with a lead story.'),
          fauxToolCall('apply_changes', {
            expectedSequence: currentSequence(context),
            patch: formatPatch([
              { type: 'write', path: 'templates/home.liquid', content: EDITORIAL_HOME },
              { type: 'write', path: THEME, content: `${theme}${EDITORIAL_CSS}` },
            ]),
          }),
        ],
        { stopReason: 'toolUse' },
      ),
    fauxAssistantMessage(
      'The blog now has a warm paper palette, serif type and an editorial front page with the newest post as the lead.',
    ),
  ];
}

const LIST_RULE = '.post-list { display: grid; gap: 0; max-width: var(--content-width); }';
const FIXED_COLUMNS = 'grid-template-columns: 34rem 34rem;';

/**
 * The Phase 6 exit scenario: a two-column post list with fixed column widths, which overflows on
 * phones and tablets. The agent finishes without inspecting; the platform's browser inspection
 * reports the overflow, and the next step repairs it only when that report names the post list.
 * (A scripted stand-in for the model's reasoning; the detection is real.)
 */
export function responsiveRepairSteps(): FauxResponseStep[] {
  return [
    (context) =>
      fauxAssistantMessage(
        [
          fauxText('Putting the posts in two columns.'),
          fauxToolCall('apply_changes', {
            expectedSequence: currentSequence(context),
            patch: formatPatch([
              {
                type: 'replace',
                path: THEME,
                oldText: LIST_RULE,
                newText: `.post-list { display: grid; gap: 1.5rem 2.5rem; ${FIXED_COLUMNS} max-width: none; }`,
              },
            ]),
          }),
        ],
        { stopReason: 'toolUse' },
      ),
    fauxAssistantMessage('The posts are now in two columns.'),
    (context) => {
      const report = lastUserText(context);
      if (!report.includes('inspect.horizontal-overflow') || !report.includes('section.post-list'))
        return fauxAssistantMessage('The inspection found nothing to fix.');
      return fauxAssistantMessage(
        [
          fauxText('The fixed columns overflow narrow screens; letting them wrap.'),
          fauxToolCall('apply_changes', {
            expectedSequence: currentSequence(context),
            patch: formatPatch([
              {
                type: 'replace',
                path: THEME,
                oldText: FIXED_COLUMNS,
                newText: 'grid-template-columns: repeat(auto-fit, minmax(min(100%, 22rem), 1fr));',
              },
            ]),
          }),
        ],
        { stopReason: 'toolUse' },
      );
    },
    fauxAssistantMessage('The posts show in two columns on wide screens and in one on phones.'),
  ];
}
