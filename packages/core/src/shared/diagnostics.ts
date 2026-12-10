export type DiagnosticSeverity = 'error' | 'warning';

export interface Diagnostic {
  severity: DiagnosticSeverity;
  /** Stable machine-readable code, e.g. `html.element-not-allowed`. */
  code: string;
  message: string;
  /** Workspace file the problem comes from, when known. */
  path?: string;
  /** 1-based position in `path`, when the source position is known. */
  line?: number;
  column?: number;
  /** A short piece of the offending output, for problems found after rendering. */
  excerpt?: string;
  /** The page being rendered, e.g. `/blog/first-post/`, for problems that depend on the route. */
  route?: string;
}

export class DiagnosticError extends Error {
  readonly diagnostics: Diagnostic[];

  constructor(diagnostics: Diagnostic[]) {
    super(diagnostics.map((item) => `${item.code}: ${item.message}`).join('\n'));
    this.name = 'DiagnosticError';
    this.diagnostics = diagnostics;
  }
}

export function error(
  code: string,
  message: string,
  path?: string,
  details: Pick<Diagnostic, 'line' | 'column' | 'excerpt' | 'route'> = {},
): Diagnostic {
  const diagnostic: Diagnostic = { severity: 'error', code, message };
  if (path) diagnostic.path = path;
  for (const [key, value] of Object.entries(details))
    if (value !== undefined) Object.assign(diagnostic, { [key]: value });
  return diagnostic;
}

export function warning(
  code: string,
  message: string,
  path?: string,
  details: Pick<Diagnostic, 'line' | 'column' | 'excerpt' | 'route'> = {},
): Diagnostic {
  return { ...error(code, message, path, details), severity: 'warning' };
}

export function hasErrors(diagnostics: readonly Diagnostic[]): boolean {
  return diagnostics.some((item) => item.severity === 'error');
}

/** Adds the route to diagnostics that do not name one yet. */
export function onRoute(diagnostics: readonly Diagnostic[], route: string): Diagnostic[] {
  return diagnostics.map((item) => (item.route ? item : { ...item, route }));
}

const EXCERPT_LENGTH = 160;

/** Collapses whitespace and shortens text for an excerpt. */
export function excerptOf(text: string): string {
  const flat = text.replace(/\s+/gu, ' ').trim();
  return flat.length > EXCERPT_LENGTH ? `${flat.slice(0, EXCERPT_LENGTH - 1)}…` : flat;
}
