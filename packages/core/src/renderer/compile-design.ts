import { GLOBAL_NAMES, SCOPE_NAMES } from './context.js';
import type { RouteKind } from '../routes/manifest.js';
import { checkCodeBlockContrast } from '../security/code-blocks.js';
import { checkDesignKnobs } from '../security/design-knobs.js';
import { checkDesignTokens } from '../security/design-tokens.js';
import { checkStylesheet } from '../security/css.js';
import { error, hasErrors, type Diagnostic } from '../shared/diagnostics.js';
import { sha256 } from '../shared/hash.js';
import { compileTemplates, type CompiledTemplates } from '../templates/liquid.js';
import {
  checkWorkspace,
  workspaceHash,
  type DesignManifest,
  type DesignWorkspace,
} from '../design/workspace.js';

/**
 * What the trusted side needs of a checked design: plain data, so it can cross from a
 * render process to the parent. The parsed templates stay in the render process.
 */
export interface DesignSummary {
  hash: string;
  manifest: DesignManifest;
  /** Canonical CSS of every stylesheet in manifest order. */
  css: string;
  /** Content-addressed public path of the theme stylesheet. */
  cssPath: string;
  warnings: Diagnostic[];
}

export interface CompiledDesign extends DesignSummary {
  templates: CompiledTemplates;
}

export interface CompileResult<T extends DesignSummary = CompiledDesign> {
  design: T | null;
  diagnostics: Diagnostic[];
}

export function summarize({
  hash,
  manifest,
  css,
  cssPath,
  warnings,
}: DesignSummary): DesignSummary {
  return { hash, manifest, css, cssPath, warnings };
}

export type TemplateKey = keyof DesignManifest['templates'];

export function templateKey(kind: RouteKind): TemplateKey {
  return kind === 'not-found' ? 'notFound' : kind;
}

const ROUTE_KINDS = Object.keys(SCOPE_NAMES) as RouteKind[];
/** Liquid's own names, always available inside loops. */
const BUILTIN_NAMES = new Set([
  'forloop',
  'tablerowloop',
  'empty',
  'blank',
  'nil',
  'null',
  'true',
  'false',
]);

function checkBindings(
  templates: CompiledTemplates,
  path: string,
  allowed: ReadonlySet<string>,
): Diagnostic[] {
  return templates
    .globalsOf(path)
    .map((name) => name.split(/[.[]/u)[0] ?? name)
    .filter((name, index, names) => names.indexOf(name) === index)
    .filter((name) => !allowed.has(name) && !BUILTIN_NAMES.has(name))
    .map((name) =>
      error(
        'template.unknown-binding',
        `"${name}" is not available here; use ${[...allowed].join(', ')}`,
        path,
      ),
    );
}

/**
 * Validates a workspace and prepares it for rendering. Pure: same files, same result. Parses
 * untrusted templates and CSS, so production code runs it inside a render process
 * (`createRenderer`), which also caches the result by workspace hash.
 */
export function compileDesign(workspace: DesignWorkspace): CompileResult {
  const { manifest, diagnostics } = checkWorkspace(workspace);
  if (!manifest || hasErrors(diagnostics)) return { design: null, diagnostics };

  const compiled = compileTemplates(workspace.files);
  diagnostics.push(...compiled.diagnostics);
  const css: string[] = [];
  for (const path of manifest.styles) {
    const checked = checkStylesheet(workspace.files[path] ?? '', path);
    diagnostics.push(...checked.diagnostics);
    if (checked.css !== null) css.push(checked.css);
  }
  if (!compiled.templates || hasErrors(diagnostics)) return { design: null, diagnostics };
  const stylesheets = manifest.styles.map((path) => ({ path, css: workspace.files[path] ?? '' }));
  diagnostics.push(
    ...checkCodeBlockContrast(stylesheets),
    ...checkDesignTokens(stylesheets),
    ...checkDesignKnobs(manifest.knobs, stylesheets),
  );

  diagnostics.push(...checkBindings(compiled.templates, manifest.layout, new Set(GLOBAL_NAMES)));
  for (const kind of ROUTE_KINDS)
    diagnostics.push(
      ...checkBindings(
        compiled.templates,
        manifest.templates[templateKey(kind)],
        new Set([...GLOBAL_NAMES, ...SCOPE_NAMES[kind]]),
      ),
    );
  // A template shared by several routes reports the same binding once.
  const unique = diagnostics.filter(
    (item, index) =>
      diagnostics.findIndex(
        (other) =>
          other.code === item.code && other.message === item.message && other.path === item.path,
      ) === index,
  );
  if (hasErrors(unique)) return { design: null, diagnostics: unique };

  const stylesheet = css.join('\n');
  return {
    diagnostics: unique,
    design: {
      hash: workspaceHash(workspace),
      manifest,
      templates: compiled.templates,
      css: stylesheet,
      cssPath: `/assets/theme.${sha256(stylesheet).slice(0, 12)}.css`,
      warnings: unique,
    },
  };
}
