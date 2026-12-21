import type { DesignWorkspace } from '../design/workspace.js';
import { checkStylesheet } from '../security/css.js';
import { readabilityReport, type ReadabilityReport } from '../security/readability.js';
import { writerTextProfile, type WriterTextEntry } from '../security/writer-text.js';
import { DiagnosticError, type Diagnostic } from '../shared/diagnostics.js';
import {
  compileDesign,
  summarize,
  type CompiledDesign,
  type DesignSummary,
} from './compile-design.js';

/**
 * Work on untrusted design input. Everything that parses or runs a design's templates or CSS is
 * a job, so it can run in a render process that the pool kills when it overruns.
 */
export type DesignJob =
  | { kind: 'compile'; hash: string; files: DesignWorkspace['files'] }
  | {
      kind: 'render';
      hash: string;
      files: DesignWorkspace['files'];
      /** Workspace paths of the route template and the layout. */
      route: string;
      layout: string;
      globals: Record<string, unknown>;
      scope: Record<string, unknown>;
    }
  /** Checks one stylesheet, e.g. a draft the model is still writing; nothing is cached. */
  | { kind: 'stylesheet'; css: string }
  /** Where a design puts words on the page the writer may not have written (ADR-035). */
  | { kind: 'writer-text'; files: DesignWorkspace['files'] }
  /** What can be read from the CSS about how readable the design is (ADR-040). */
  | { kind: 'readability'; hash: string; files: DesignWorkspace['files']; language: string }
  /** Busy-waits; lets tests prove that a stuck render process is killed. */
  | { kind: 'spin'; ms: number }
  /** Allocates until the heap limit; lets tests prove that memory limits hold. */
  | { kind: 'allocate' }
  /** Tries what the sandbox forbids and reports what worked. */
  | { kind: 'sandbox-check'; readablePath: string };

export type DesignJobResult =
  | { ok: true; summary: DesignSummary; diagnostics: Diagnostic[] }
  | { ok: true; html: { route: string; layout: string } }
  | { ok: true; sandbox: SandboxReport }
  | { ok: true; css: string }
  | { ok: true; writerText: WriterTextEntry[] }
  | { ok: true; readability: ReadabilityReport }
  | { ok: false; diagnostics: Diagnostic[] };

/** For each capability: true when the render process could use it. All should be false. */
export interface SandboxReport {
  readFile: boolean;
  writeFile: boolean;
  network: boolean;
  childProcess: boolean;
  environment: boolean;
  codeFromStrings: boolean;
}

async function attempt(action: () => unknown): Promise<boolean> {
  try {
    await action();
    return true;
  } catch {
    return false;
  }
}

async function checkSandbox(readablePath: string): Promise<SandboxReport> {
  const fs = await import('node:fs/promises');
  const childProcess = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  return {
    readFile: await attempt(() => fs.readFile(readablePath)),
    writeFile: await attempt(() => fs.writeFile(`${tmpdir()}/vibelog-sandbox-check`, 'x')),
    network: await attempt(() =>
      fetch('https://example.com/', { signal: AbortSignal.timeout(2_000) }),
    ),
    childProcess: await attempt(() => childProcess.execFileSync('true')),
    environment: Object.keys(process.env).length > 0,
    // oxlint-disable-next-line no-new-func, typescript/no-implied-eval -- proves it is refused
    codeFromStrings: await attempt(() => new Function('return 1')),
  };
}

/** Allocates until the process hits its heap limit and dies. */
function exhaustHeap(): never {
  const hoard: number[][] = [];
  for (;;) hoard.push(Array.from({ length: 1_000_000 }, (_, index) => index));
}

const COMPILED_DESIGNS = 16;

/**
 * Runs design jobs with a small cache of compiled designs keyed by workspace hash. One runner per
 * render process; the inline runner (tests) has its own.
 */
export function createJobRunner(): (job: DesignJob) => Promise<DesignJobResult> {
  const compiled = new Map<string, ReturnType<typeof compileDesign>>();
  const compile = (hash: string, files: DesignWorkspace['files']) => {
    const cached = compiled.get(hash);
    if (cached) {
      compiled.delete(hash);
      compiled.set(hash, cached);
      return cached;
    }
    const result = compileDesign({ files });
    compiled.set(hash, result);
    if (compiled.size > COMPILED_DESIGNS) compiled.delete(compiled.keys().next().value ?? hash);
    return result;
  };
  const render = async (
    design: CompiledDesign,
    path: string,
    locals: Record<string, unknown>,
    globals: Record<string, unknown>,
  ) => {
    try {
      return await design.templates.render(path, locals, globals);
    } catch (cause) {
      throw new DiagnosticError([design.templates.diagnose('template.render', cause, path)]);
    }
  };

  return async (job) => {
    try {
      switch (job.kind) {
        case 'compile': {
          const { design, diagnostics } = compile(job.hash, job.files);
          return design
            ? { ok: true, summary: summarize(design), diagnostics }
            : { ok: false, diagnostics };
        }
        case 'render': {
          const { design, diagnostics } = compile(job.hash, job.files);
          if (!design) return { ok: false, diagnostics };
          return {
            ok: true,
            html: {
              route: await render(design, job.route, job.scope, job.globals),
              layout: await render(design, job.layout, {}, job.globals),
            },
          };
        }
        case 'stylesheet': {
          const checked = checkStylesheet(job.css);
          return checked.css === null
            ? { ok: false, diagnostics: checked.diagnostics }
            : { ok: true, css: checked.css };
        }
        case 'writer-text':
          return { ok: true, writerText: writerTextProfile(job.files) };
        case 'readability': {
          // A design that does not compile has nothing to measure; its errors are reported there.
          const { design } = compile(job.hash, job.files);
          const stylesheets = (design?.manifest.styles ?? []).map((path) => ({
            path,
            css: job.files[path] ?? '',
          }));
          return { ok: true, readability: readabilityReport(stylesheets, job.language) };
        }
        case 'spin': {
          const until = Date.now() + job.ms;
          while (Date.now() < until) {
            // Deliberately blocks the thread.
          }
          return { ok: false, diagnostics: [] };
        }
        case 'allocate':
          return exhaustHeap();
        case 'sandbox-check':
          return { ok: true, sandbox: await checkSandbox(job.readablePath) };
      }
    } catch (cause) {
      if (cause instanceof DiagnosticError) return { ok: false, diagnostics: cause.diagnostics };
      throw cause;
    }
  };
}
