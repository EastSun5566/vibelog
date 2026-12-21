import { componentCatalog } from '../components/index.js';
import { KNOB_UNITS, MAX_KNOBS, WORKSPACE_LIMITS } from '../design/workspace.js';
import { GLOBAL_NAMES, SCOPE_NAMES } from '../renderer/context.js';
import { PAGE_SIZE } from '../routes/manifest.js';
import { ALLOWED_AT_RULES, ALLOWED_FUNCTIONS } from '../security/css.js';
import { DESIGN_TOKENS } from '../security/design-tokens.js';
import { DESIGN_ELEMENTS, ELEMENT_ATTRIBUTES, GLOBAL_ATTRIBUTES } from '../security/html.js';
import { WRITER_TEXT_FILTERS } from '../security/writer-text.js';
import { ALLOWED_FILTERS, ALLOWED_TAGS } from '../templates/liquid.js';

const list = (items: Iterable<string>) => [...items].sort().join(', ');

/** What each platform component renders, for the design agent. */
const COMPONENT_NOTES: Record<string, string> = {
  'vibe-outlet': 'Layout only, exactly once: where the route template goes.',
  'vibe-post-content':
    'The article body (trusted HTML from Markdown: headings with ids, paragraphs, lists, tables, blockquotes, images, `pre.vibe-code` code blocks, MathML). Rendered as `<div class="vibe-post-content prose …">`; style it through that class and its descendants.',
  'vibe-toc':
    'Table of contents of the post (h2 and h3) as `nav.vibe-toc > ol > li.depth-2|depth-3 > a`; empty when the post has no headings.',
  'vibe-pagination':
    'Archive previous/next links (`nav.vibe-pagination > a[rel]`); on home, a link to all posts when there are more than one page.',
  'vibe-post-navigation':
    'Newer and older post links (`nav.vibe-post-navigation > a[rel] > span`).',
  'vibe-tag-list':
    "The post's tags on a post page, every tag elsewhere (`ul.vibe-tag-list > li > a[rel=tag]`).",
  'vibe-search':
    'The search box and results (Pagefind). Style through `.vibe-search` and the `--pf-*` custom properties.',
  'vibe-rss-link': 'A link to the RSS feed (`a.vibe-rss-link`).',
};

/** The component catalog with what each one renders. */
export function componentGuide(): {
  name: string;
  routes: readonly string[] | 'all';
  required: readonly string[];
  renders: string;
}[] {
  return componentCatalog().map((component) => ({
    ...component,
    routes: component.name === 'vibe-outlet' ? ['layout'] : component.routes,
    renders: COMPONENT_NOTES[component.name] ?? '',
  }));
}

/**
 * The design language, generated from the same allowlists the validators use, so the agent's
 * documentation cannot drift from what is accepted.
 */
export function designLanguageGuide(): string {
  const attributes = Object.entries(ELEMENT_ATTRIBUTES)
    .map(([element, names]) => `${element}: ${list(names)}`)
    .join('; ');
  const scopes = Object.entries(SCOPE_NAMES)
    .map(([kind, names]) => `${kind}: ${names.length ? names.join(', ') : '(none)'}`)
    .join('; ');
  const components = componentGuide()
    .map(
      (component) =>
        `- <${component.name}></${component.name}> — ${component.renders} Routes: ${
          component.routes === 'all' ? 'all' : component.routes.join(', ')
        }.${component.required.length ? ` Required exactly once on: ${component.required.join(', ')}.` : ''}`,
    )
    .join('\n');
  const tokens = (required: boolean) =>
    DESIGN_TOKENS.filter((token) => token.required === required)
      .map((token) => `\`${token.name}\` (${token.role})`)
      .join(', ');
  return `# VibeLog design language

A design is a workspace of text files: \`manifest.json\`, Liquid templates (\`.liquid\`) and CSS (\`.css\`).
The platform renders every page from it, adds the document head (title, meta, feeds, CSP, styles) and the
article content. Designs never write \`<html>\`, \`<head>\`, \`<body>\`, scripts or styles in markup.

## Files
- \`manifest.json\`: {"version":1,"name","description","layout","templates":{"home","post","archive","tag","tags","search","notFound"},"styles":[…css paths],"knobs":[…] (optional, see Knobs)}. Keep its shape; point it at files that exist.
- Paths: lowercase letters, digits, "-", "_", "/", at most ${String(WORKSPACE_LIMITS.maxPathDepth)} levels, ending in .liquid or .css.
- Limits: ${String(WORKSPACE_LIMITS.maxFiles)} files, ${String(WORKSPACE_LIMITS.maxFileBytes / 1024)} KiB per file, ${String(WORKSPACE_LIMITS.maxWorkspaceBytes / 1024)} KiB in all, partials nested at most ${String(WORKSPACE_LIMITS.maxTemplateNesting)} deep.

## Routes (fixed; designs cannot add or rename them)
home "/" (newest ${String(PAGE_SIZE)} posts), archive "/blog/", "/blog/2/"… (${String(PAGE_SIZE)} per page), post "/blog/<slug>/", tags "/tags/", tag "/tags/<slug>/" (every post with the tag), search "/search/", not-found "/404.html".
The layout wraps every route template.

## Liquid
- Tags: ${list(ALLOWED_TAGS)}. Output with {{ … }} is HTML-escaped; there is no way to output raw HTML.
- \`render\` takes a literal path and explicit arguments: {% render 'components/card.liquid', post: post %}. A partial sees only its arguments and the globals.
- Filters: ${list(ALLOWED_FILTERS)}. Dates are ISO strings; format with \`date: "%Y-%m-%d"\` (UTC).
- Unknown variables are errors. Globals on every page: ${GLOBAL_NAMES.join(', ')}.
  - site {title, description, language}; author {name, bio}; nav {home, archive, tags, search, rss} (URLs);
    route {kind, path}; tags [TagView]; text {…}: platform strings in the blog's language (e.g. text.posts, text.tags, text.search); get_route_context lists every key.
- Route variables: ${scopes}.
  - PostView {slug, title, description, url, publishedAt, updatedAt, tags [TagView], readingTimeMinutes, headings [{depth, slug, text}]}.
  - TagView {name, slug, url, count}. page {number, total, previousUrl, nextUrl}.
- Use get_route_context to see real values before writing a template.

## HTML
- Elements: ${list(DESIGN_ELEMENTS)}.
- Attributes on every element: ${list(GLOBAL_ATTRIBUTES)}, aria-*, data-* (not data-vibe-* or data-pagefind-*). Per element: ${attributes}.
- The \`style\` attribute is checked like CSS. No event handlers, forms, iframes, SVG, scripts or <style>.
- Links: site paths ("/blog/"), fragments, https: and mailto:. Prefer the URLs from the context (post.url, tag.url, nav.*).
- Images in designs: site paths only; designs load nothing from other hosts.
- Custom elements need an explicit closing tag: <vibe-toc></vibe-toc>.
- One <h1> per page is expected; keep heading levels in order and give navigation landmarks labels.

## Platform components
${components}
Extra attributes on a component: only \`class\` (added to the rendered element).

## CSS
- At-rules: ${list(ALLOWED_AT_RULES)}. No @import or @font-face: use system font stacks (e.g. system-ui, Georgia, ui-monospace, "Noto Serif TC").
- Functions: ${list(ALLOWED_FUNCTIONS)}. No url() or anything that loads a resource.
- Platform CSS comes first and styles code blocks (.vibe-code with --shiki-* variables), math and a skip link; override freely.
- Code blocks: the syntax colors and the block's background follow its color-scheme. For dark code blocks, set color-scheme: dark on .vibe-code and keep its background: the dark syntax theme comes with one, and older browsers fall back to the light theme on a light one. A background of your own needs the matching color-scheme in the same rule, or the code cannot be read. Never darken only the background.
- Never hide the article (.vibe-post-content) or the search UI; publishing refuses designs that do.
- Pages must work from 320px wide up: no fixed widths that overflow, wrap long words in titles and code.

## Design tokens
The writer's Style panel changes the design through custom properties in the first \`:root\` rule of the
manifest's first stylesheet. Keep that contract in every design:
- Declare the required tokens there: ${tokens(true)}. Optional tokens the panel also sets: ${tokens(false)}; also \`color-scheme\` (light or dark).
- Use them with \`var()\` wherever the design sets those things (page background, body text, links, body font), so the panel's changes show everywhere. Define more tokens of your own (type scale, widths, radius) on the same rule.
- Set other colors through tokens or values derived from them, not literal colors in rules.
- A change that removes a required token or stops using one is refused.
- A request about colors, fonts or mood alone is a change to these token values: edit the \`:root\` rule only.

## Knobs
Knobs are sliders the writer gets in the Style panel, one per token, declared in \`manifest.json\` as
"knobs": [{"label","token","min","max","step","unit"}]. Add them when a change sets a size the writer may want to tune
afterwards (heading or masthead size, column width, spacing, line height), at most ${String(MAX_KNOBS)}. For example
{"label":"Heading size","token":"--heading-size","min":1.6,"max":3,"step":0.1,"unit":"rem"}.
- The token is declared in the first \`:root\` rule with a plain number in the knob's unit (${KNOB_UNITS.map((unit) => (unit ? unit : 'no unit')).join(', ')}), within min and max, and used with \`var()\`. Token names are lowercase letters and "-".
- Knobs move sizes, never colors or fonts. Labels are short (at most 24 characters), in the writer's language when you can tell it.
- min < max, step > 0, at most 200 steps. Readable at every position: a font size of html, body or :root needs min ≥ 1rem (16px, 100%); other font sizes ≥ 0.75rem (12px); line heights ≥ 1.2 (no px). A plain number in a font size counts as em.
- Keep the knobs a design already has, unless the change removes what they control; then remove the knob too.

## The writer's words
The design never changes, shortens or adds to the writer's words. An AI change that does is refused.
- Show the writer's fields (titles, descriptions, names, bio, tag names, headings) as written. The only filters
  allowed on them are ${list(WRITER_TEXT_FILTERS)}. Shorten or restyle them with CSS: \`line-clamp\`, \`text-overflow\`,
  \`text-transform\`.
- Take UI words (labels, headings of sections, links) from \`text\`. Do not write words of your own in templates,
  Liquid strings or CSS \`content\`; punctuation and symbols (·, →, —) are fine. For example
  \`{{ post.readingTimeMinutes }} {{ text.minuteRead }}\` and \`{{ text.readMore }}\`.
- Words the writer gives in the request may be used exactly as given.

## Validation
Every apply_changes call is one transaction: all changes are applied to a copy, the templates and CSS are checked,
and one page of each route kind is rendered. If anything fails, nothing changes and the diagnostics say which file,
line and route. Fix those and try again with the same expectedSequence.
`;
}
