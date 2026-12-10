import { parseFragment, serialize } from 'parse5';
import {
  COMPONENTS,
  OUTLET,
  componentContext,
  componentsFor,
  type TrustedAsset,
} from '../components/index.js';
import type { ContentSnapshot } from '../content/types.js';
import type { DesignWorkspace } from '../design/workspace.js';
import type { SiteRoute } from '../routes/manifest.js';
import { checkDocument } from '../security/document.js';
import {
  checkDesignMarkup,
  isElement,
  parseDesignFragment,
  type ChildNode,
  type Element,
  type ParentNode,
} from '../security/html.js';
import { isSitePath } from '../security/url.js';
import {
  DiagnosticError,
  error,
  hasErrors,
  onRoute,
  type Diagnostic,
} from '../shared/diagnostics.js';
import { escapeHtml } from '../shared/escape.js';
import { platformText } from '../shared/localization.js';
import { templateKey, type DesignSummary } from './compile-design.js';
import { CONTENT_SECURITY_POLICY, renderHead, type RenderMode } from './head.js';
import { PREVIEW_RUNTIME_PATH } from '../preview/runtime.js';
import { PLATFORM_CSS_PATH, SEARCH_ASSETS, SYNTAX_CSS_PATH } from './platform-css.js';

export interface RenderPageInput {
  content: ContentSnapshot;
  design: DesignWorkspace;
  route: SiteRoute;
  /** Public origin of the site, for canonical URLs. */
  siteUrl: string;
  mode: RenderMode;
  /**
   * Preview only: the path prefix the preview is served under, e.g. `/s/<token>/`. Site paths in
   * the finished page are prefixed with it, and the page loads the preview runtime from it
   * (`PREVIEW_RUNTIME_PATH`), which reports navigation and scrolling to the Studio.
   */
  basePath?: string;
}

export interface AssetReference {
  path: string;
  kind: 'platform-css' | 'syntax-css' | 'theme-css' | 'search' | 'preview-runtime';
}

export interface RenderPageResult {
  html: string;
  assets: AssetReference[];
  diagnostics: Diagnostic[];
}

function walkElements(node: ParentNode, visit: (element: Element) => void): void {
  for (const child of node.childNodes)
    if (isElement(child)) {
      visit(child);
      walkElements(child, visit);
    }
}

function count(root: ParentNode, name: string): number {
  let total = 0;
  walkElements(root, (element) => {
    if (element.tagName === name) total += 1;
  });
  return total;
}

function replaceWith(element: Element, nodes: ChildNode[]): void {
  const parent = element.parentNode;
  if (!parent) return;
  const index = parent.childNodes.indexOf(element);
  for (const node of nodes) node.parentNode = parent;
  parent.childNodes.splice(index, 1, ...nodes);
}

/** Parses trusted component HTML into nodes; trusted nodes are never re-checked as design markup. */
function trustedNodes(html: string): ChildNode[] {
  return parseFragment(html).childNodes;
}

/** Attributes holding site paths; `base-url` is where Pagefind's UI resolves result links. */
const SITE_PATH_ATTRIBUTES = new Set(['href', 'src', 'base-url']);

function prefixSitePaths(root: ParentNode, basePath: string): void {
  const prefix = basePath.replace(/\/+$/u, '');
  walkElements(root, (element) => {
    for (const attribute of element.attrs)
      if (SITE_PATH_ATTRIBUTES.has(attribute.name) && isSitePath(attribute.value))
        attribute.value = `${prefix}${attribute.value}`;
  });
}

/** Re-parsing the page must give the same tree; otherwise nesting changed meaning on the way. */
function isStable(body: string): boolean {
  return serialize(parseFragment(body)) === body;
}

/** Output of a design's route template and layout, as rendered in a render process. Untrusted. */
export interface RenderedTemplates {
  route: string;
  layout: string;
}

/** Workspace path of the template a route renders. */
export function routeTemplatePath(design: DesignSummary, route: SiteRoute): string {
  return design.manifest.templates[templateKey(route.kind)];
}

/**
 * The trusted half of rendering, on the main thread: checks the untrusted template output,
 * composes route and layout, inserts platform components, adds the platform head and checks the
 * finished document. Throws a DiagnosticError when the design output breaks a rule.
 */
export function assemblePage(
  input: RenderPageInput,
  design: DesignSummary,
  rendered: RenderedTemplates,
): RenderPageResult {
  try {
    return assemble(input, design, rendered);
  } catch (cause) {
    if (cause instanceof DiagnosticError)
      throw new DiagnosticError(onRoute(cause.diagnostics, input.route.path));
    throw cause;
  }
}

function assemble(
  input: RenderPageInput,
  design: DesignSummary,
  rendered: RenderedTemplates,
): RenderPageResult {
  const { content, route, mode } = input;
  const diagnostics: Diagnostic[] = [];
  const routeTemplate = routeTemplatePath(design, route);
  const allowed = componentsFor(route.kind);

  const routeFragment = parseDesignFragment(rendered.route);
  diagnostics.push(
    ...checkDesignMarkup(routeFragment, { components: allowed, path: routeTemplate }),
  );
  const layout = parseDesignFragment(rendered.layout);
  diagnostics.push(
    ...checkDesignMarkup(layout, {
      components: new Set([...allowed, OUTLET]),
      path: design.manifest.layout,
    }),
  );
  // The walks below recurse; stop before them when the markup nests too deeply.
  if (diagnostics.some((item) => item.code === 'html.too-deep'))
    throw new DiagnosticError(diagnostics);
  const outlets = count(layout, OUTLET);
  if (outlets !== 1)
    diagnostics.push(
      error(
        'layout.outlet',
        `The layout needs exactly one <${OUTLET}></${OUTLET}>; found ${String(outlets)}`,
        design.manifest.layout,
      ),
    );
  for (const component of COMPONENTS.values())
    if (component.requiredOn?.includes(route.kind)) {
      const found = count(routeFragment, component.name) + count(layout, component.name);
      if (found !== 1)
        diagnostics.push(
          error(
            'route.required-component',
            `${route.kind} pages need exactly one <${component.name}>; found ${String(found)}`,
            routeTemplate,
          ),
        );
    }
  if (hasErrors(diagnostics)) throw new DiagnosticError(diagnostics);

  // Compose: the route goes into the layout, then platform components replace their placeholders.
  let outlet: Element | undefined;
  walkElements(layout, (element) => {
    if (element.tagName === OUTLET) outlet = element;
  });
  if (outlet) replaceWith(outlet, routeFragment.childNodes);
  const context = componentContext(content, route);
  const assets = new Set<TrustedAsset>();
  const placeholders: Element[] = [];
  walkElements(layout, (element) => {
    if (COMPONENTS.has(element.tagName)) placeholders.push(element);
  });
  for (const placeholder of placeholders) {
    const component = COMPONENTS.get(placeholder.tagName);
    if (!component) continue;
    const className = placeholder.attrs.find((item) => item.name === 'class')?.value ?? '';
    replaceWith(placeholder, trustedNodes(component.render(context, className)));
    for (const asset of component.assets ?? []) assets.add(asset);
  }
  if (mode === 'preview' && input.basePath) prefixSitePaths(layout, input.basePath);

  const text = platformText(content.site.language);
  let mainId = false;
  walkElements(layout, (element) => {
    if (element.attrs.some((item) => item.name === 'id' && item.value === 'main-content'))
      mainId = true;
  });
  const skip = mainId
    ? `<a class="vibe-skip-link" href="#main-content">${escapeHtml(text.skipToContent)}</a>`
    : '';
  if (!mainId)
    diagnostics.push({
      severity: 'warning',
      code: 'layout.main-landmark',
      message: 'Give the main content element id="main-content" so keyboard users can skip to it',
      path: design.manifest.layout,
    });
  const body = `${skip}${serialize(layout)}`;
  if (!isStable(body))
    throw new DiagnosticError([
      error(
        'html.unstable-nesting',
        'Elements are nested in a way HTML does not allow (for example a <div> inside a <p>)',
        routeTemplate,
      ),
    ]);

  const search = assets.has('search');
  let head = renderHead({
    content,
    route,
    post: context.post,
    siteUrl: input.siteUrl,
    mode,
    themeCssPath: design.cssPath,
    search,
  });
  const prefix = mode === 'preview' && input.basePath ? input.basePath.replace(/\/+$/u, '') : '';
  const runtime = prefix ? `${prefix}${PREVIEW_RUNTIME_PATH}` : null;
  if (mode === 'preview' && input.basePath) {
    const fragment = parseFragment(head);
    prefixSitePaths(fragment, input.basePath);
    head = `${serialize(fragment)}\n<script type="module" src="${escapeHtml(runtime ?? '')}"></script>`;
  }
  const html = `<!DOCTYPE html>\n<html lang="${escapeHtml(content.site.language)}">\n<head>\n${head}\n</head>\n<body class="route-${route.kind}">${body}</body>\n</html>\n`;

  const stylesheets = [
    PLATFORM_CSS_PATH,
    SYNTAX_CSS_PATH,
    design.cssPath,
    ...(search ? [SEARCH_ASSETS.stylesheet] : []),
  ];
  const documentProblems = checkDocument(html, {
    scripts: new Set([
      ...(search ? [`${prefix}${SEARCH_ASSETS.script}`] : []),
      ...(runtime ? [runtime] : []),
    ]),
    stylesheets: new Set(stylesheets.map((path) => `${prefix}${path}`)),
    contentSecurityPolicy: CONTENT_SECURITY_POLICY,
  });
  if (documentProblems.length) throw new DiagnosticError(documentProblems);

  return {
    html,
    diagnostics: onRoute([...design.warnings, ...diagnostics], route.path),
    assets: [
      { path: PLATFORM_CSS_PATH, kind: 'platform-css' },
      { path: SYNTAX_CSS_PATH, kind: 'syntax-css' },
      { path: design.cssPath, kind: 'theme-css' },
      ...(search ? [{ path: SEARCH_ASSETS.script, kind: 'search' as const }] : []),
      ...(runtime ? [{ path: PREVIEW_RUNTIME_PATH, kind: 'preview-runtime' as const }] : []),
    ],
  };
}
