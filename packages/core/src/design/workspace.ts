import { z } from 'zod';
import { error, type Diagnostic } from '../shared/diagnostics.js';
import { hashJson } from '../shared/hash.js';

/** A design is a small set of logical text files. It is never an OS directory. */
export interface DesignWorkspace {
  files: Readonly<Record<string, string>>;
}

export const WORKSPACE_LIMITS = {
  maxFiles: 64,
  maxFileBytes: 128 * 1024,
  maxWorkspaceBytes: 512 * 1024,
  maxPathDepth: 4,
  maxPathLength: 128,
  maxTemplateNesting: 16,
} as const;

export const MANIFEST_PATH = 'manifest.json';

const SEGMENT = /^[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9]+)*$/u;
const EXTENSIONS = new Set(['.liquid', '.css']);

const templatePath = z.string().regex(/\.liquid$/u, 'Templates must be .liquid files');
/** Units a knob's value may have; `''` is a plain number, such as a line height or a scale. */
export const KNOB_UNITS = ['rem', 'em', 'px', '%', ''] as const;
export const MAX_KNOBS = 4;

/**
 * A slider the Style panel shows for one numeric token of the first `:root` rule (ADR-038). The
 * agent adds knobs for sizes a writer may want to tune; `checkDesignKnobs` checks their ranges.
 */
export const knobSchema = z
  .object({
    label: z.string().trim().min(1).max(24),
    // The token names the Style panel can read: see `readRootTokens`.
    token: z.string().regex(/^--[a-z][a-z-]{0,39}$/u, 'Knob tokens look like --heading-size'),
    min: z.number(),
    max: z.number(),
    step: z.number(),
    unit: z.enum(KNOB_UNITS),
  })
  .strict();
export type DesignKnob = z.infer<typeof knobSchema>;

export const manifestSchema = z
  .object({
    version: z.literal(1),
    name: z.string().min(1).max(80),
    description: z.string().max(500).default(''),
    layout: templatePath,
    templates: z
      .object({
        home: templatePath,
        post: templatePath,
        archive: templatePath,
        tag: templatePath,
        tags: templatePath,
        search: templatePath,
        notFound: templatePath,
      })
      .strict(),
    styles: z
      .array(z.string().regex(/\.css$/u, 'Styles must be .css files'))
      .min(1)
      .max(8),
    knobs: z.array(knobSchema).max(MAX_KNOBS).optional(),
  })
  .strict();
export type DesignManifest = z.infer<typeof manifestSchema>;

function extension(path: string): string {
  const index = path.lastIndexOf('.');
  return index === -1 ? '' : path.slice(index);
}

/** Checks a logical workspace path; returns a reason when the path is not allowed. */
export function checkWorkspacePath(path: string): string | null {
  if (path === MANIFEST_PATH) return null;
  if (path.length === 0 || path.length > WORKSPACE_LIMITS.maxPathLength) return 'Path length';
  const segments = path.split('/');
  if (segments.length > WORKSPACE_LIMITS.maxPathDepth) return 'Path is nested too deeply';
  if (!segments.every((segment) => SEGMENT.test(segment)))
    return 'Paths use lowercase letters, digits, "-", "_" and "/" only';
  if (!EXTENSIONS.has(extension(path))) return 'Only .liquid and .css files are allowed';
  return null;
}

export function workspaceHash(workspace: DesignWorkspace): string {
  return hashJson(workspace.files);
}

export interface WorkspaceCheck {
  manifest: DesignManifest | null;
  diagnostics: Diagnostic[];
}

/** Paths, limits and the manifest: everything that can be checked without parsing templates. */
export function checkWorkspace(workspace: DesignWorkspace): WorkspaceCheck {
  const diagnostics: Diagnostic[] = [];
  const entries = Object.entries(workspace.files);
  if (entries.length > WORKSPACE_LIMITS.maxFiles)
    diagnostics.push(
      error('workspace.too-many-files', `More than ${String(WORKSPACE_LIMITS.maxFiles)} files`),
    );
  let total = 0;
  for (const [path, content] of entries) {
    const problem = checkWorkspacePath(path);
    if (problem) diagnostics.push(error('workspace.invalid-path', problem, path));
    if (typeof content !== 'string') {
      diagnostics.push(error('workspace.not-text', 'Files must be text', path));
      continue;
    }
    const bytes = Buffer.byteLength(content, 'utf8');
    total += bytes;
    if (bytes > WORKSPACE_LIMITS.maxFileBytes)
      diagnostics.push(
        error(
          'workspace.file-too-large',
          `Larger than ${String(WORKSPACE_LIMITS.maxFileBytes)} bytes`,
          path,
        ),
      );
    if (content.includes('\0'))
      diagnostics.push(error('workspace.not-text', 'NUL character', path));
  }
  if (total > WORKSPACE_LIMITS.maxWorkspaceBytes)
    diagnostics.push(
      error(
        'workspace.too-large',
        `Larger than ${String(WORKSPACE_LIMITS.maxWorkspaceBytes)} bytes`,
      ),
    );

  const source = workspace.files[MANIFEST_PATH];
  if (source === undefined) {
    diagnostics.push(error('manifest.missing', 'manifest.json is required', MANIFEST_PATH));
    return { manifest: null, diagnostics };
  }
  let json: unknown;
  try {
    json = JSON.parse(source);
  } catch {
    diagnostics.push(
      error('manifest.invalid-json', 'manifest.json is not valid JSON', MANIFEST_PATH),
    );
    return { manifest: null, diagnostics };
  }
  const parsed = manifestSchema.safeParse(json);
  if (!parsed.success) {
    for (const issue of parsed.error.issues)
      diagnostics.push(
        error(
          'manifest.invalid',
          `${issue.path.join('.') || 'manifest'}: ${issue.message}`,
          MANIFEST_PATH,
        ),
      );
    return { manifest: null, diagnostics };
  }
  const manifest = parsed.data;
  for (const path of [manifest.layout, ...Object.values(manifest.templates), ...manifest.styles])
    if (workspace.files[path] === undefined)
      diagnostics.push(error('manifest.missing-file', `${path} does not exist`, MANIFEST_PATH));
  return { manifest, diagnostics };
}
