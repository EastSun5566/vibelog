import { fork, type ChildProcess } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { error } from '../shared/diagnostics.js';
import type { DesignJob, DesignJobResult } from './design-jobs.js';

export interface ProcessPoolOptions {
  /** Render processes running at the same time. */
  size: number;
  /** Wall-clock limit per job; the process is killed when it runs over. */
  timeoutMs: number;
  /** Jobs waiting for a process before new jobs are refused. */
  maxQueue: number;
  /** V8 old-space limit of each render process, in MiB. */
  maxHeapMb: number;
  /**
   * How long `close()` and a replacement wait for a killed process to exit. A process that never
   * started emits no `exit`; without a limit, `close()` (and the worker's SIGTERM path) would
   * wait forever.
   */
  killWaitMs: number;
}

export const DEFAULT_POOL_OPTIONS: ProcessPoolOptions = {
  size: 2,
  timeoutMs: 2_000,
  maxQueue: 256,
  maxHeapMb: 128,
  killWaitMs: 2_000,
};

interface Pending {
  job: DesignJob;
  resolve: (result: DesignJobResult) => void;
  reject: (cause: Error) => void;
}

interface Slot {
  child: ChildProcess;
  current: Pending | null;
  timer: NodeJS.Timeout | null;
  stderr: string;
}

const STDERR_TAIL = 4_096;
const here = fileURLToPath(import.meta.url);
// Built code runs the compiled entry; tests and scripts run the TypeScript sources, which Node
// strips itself with a small resolve hook for the sources' `.js` specifiers.
const fromSource = here.endsWith('.ts');
const ENTRY = join(dirname(here), fromSource ? 'render-process.ts' : 'render-process.js');
const SOURCE_HOOKS = join(dirname(here), 'source-hooks.mjs');
/** The engine package: `src/renderer` or `dist/renderer`, two levels up. */
export const ENGINE_ROOT = dirname(dirname(dirname(realpathSync(here))));

/**
 * Directories holding the render process's code: the engine package and the installed
 * dependencies (the whole pnpm store when there is one, else each package's node_modules).
 * Nothing else is readable: not the app, its .env, or user files.
 */
function readableRoots(): string[] {
  const require = createRequire(here);
  const roots = new Set([ENGINE_ROOT]);
  for (const name of ['liquidjs', 'css-tree', 'zod']) {
    const resolved = realpathSync(require.resolve(name));
    const store = resolved.indexOf(`${sep}node_modules${sep}.pnpm${sep}`);
    if (store !== -1) roots.add(resolved.slice(0, store + `${sep}node_modules${sep}.pnpm`.length));
    else {
      const modules = resolved.lastIndexOf(`${sep}node_modules${sep}`);
      roots.add(
        modules === -1
          ? dirname(resolved)
          : resolved.slice(0, modules + `${sep}node_modules`.length),
      );
    }
  }
  return [...roots];
}

/**
 * Node flags of a render process. The permission model leaves it able to read only its own code:
 * no other files, no writes, no network, no child processes or workers, no native addons. It
 * cannot compile code from strings, gets no environment variables, and has a fixed heap limit.
 */
export function renderProcessFlags(maxHeapMb: number): string[] {
  return [
    ...(fromSource ? ['--import', SOURCE_HOOKS] : []),
    `--max-old-space-size=${String(maxHeapMb)}`,
    '--disallow-code-generation-from-strings',
    '--permission',
    ...readableRoots().map((root) => `--allow-fs-read=${root}`),
  ];
}

function failure(code: string, message: string): DesignJobResult {
  return { ok: false, diagnostics: [error(code, message)] };
}

/**
 * Runs design jobs in long-lived, sandboxed child processes with a hard wall-clock limit, a
 * heap limit, bounded concurrency and a bounded queue. A process that overruns, runs out of
 * memory or crashes is killed and replaced; its job fails with a diagnostic, and other jobs
 * carry on.
 *
 * Processes rather than worker threads: Node 26 does not enforce `resourceLimits` heap limits on
 * worker threads (measured in Phase 2), and a process gets the permission model and its own
 * address space.
 */
export class RenderProcessPool {
  readonly #options: ProcessPoolOptions;
  readonly #slots: Slot[] = [];
  readonly #queue: Pending[] = [];
  #flags: string[] | undefined;
  #closed = false;

  constructor(options: Partial<ProcessPoolOptions> = {}) {
    this.#options = { ...DEFAULT_POOL_OPTIONS, ...options };
    if (this.#options.size < 1) throw new Error('A render pool needs at least one process');
  }

  run(job: DesignJob): Promise<DesignJobResult> {
    if (this.#closed) return Promise.reject(new Error('The renderer is closed'));
    if (this.#queue.length >= this.#options.maxQueue)
      return Promise.resolve(
        failure('render.busy', 'Too many pages are waiting to render; try again'),
      );
    return new Promise((resolve, reject) => {
      this.#queue.push({ job, resolve, reject });
      this.#dispatch();
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const pending of this.#queue.splice(0))
      pending.reject(new Error('The renderer is closed'));
    await Promise.all(
      this.#slots.splice(0).map(async (slot) => {
        if (slot.timer) clearTimeout(slot.timer);
        slot.current?.reject(new Error('The renderer is closed'));
        slot.current = null;
        await this.#kill(slot);
      }),
    );
  }

  #spawn(): Slot {
    this.#flags ??= renderProcessFlags(this.#options.maxHeapMb);
    const child = fork(ENTRY, [], {
      execArgv: this.#flags,
      // Designs never reach secrets, even by mistake.
      env: {},
      cwd: ENGINE_ROOT,
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    const slot: Slot = { child, current: null, timer: null, stderr: '' };
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      slot.stderr = (slot.stderr + chunk).slice(-STDERR_TAIL);
    });
    child.on('message', (result: DesignJobResult) => {
      this.#finish(slot, result, false);
    });
    child.on('error', () => {
      this.#finish(slot, failure('render.crashed', 'Rendering failed unexpectedly'), true);
    });
    child.on('exit', () => {
      if (!slot.current) {
        this.#forget(slot);
        return;
      }
      const outOfMemory = /heap out of memory|Reached heap limit/u.test(slot.stderr);
      this.#finish(
        slot,
        outOfMemory
          ? failure('render.out-of-memory', 'The design used too much memory while rendering')
          : failure('render.crashed', 'Rendering stopped unexpectedly'),
        true,
      );
    });
    this.#idle(slot);
    this.#slots.push(slot);
    return slot;
  }

  /** Idle processes never keep the parent alive; busy ones do, until their job ends. */
  #idle(slot: Slot): void {
    slot.child.unref();
    slot.child.channel?.unref();
    (slot.child.stderr as { unref?: () => void } | null)?.unref?.();
  }

  #busy(slot: Slot): void {
    slot.child.ref();
    slot.child.channel?.ref();
  }

  #dispatch(): void {
    while (this.#queue.length && !this.#closed) {
      const slot =
        this.#slots.find((item) => !item.current) ??
        (this.#slots.length < this.#options.size ? this.#spawn() : undefined);
      if (!slot) return;
      const pending = this.#queue.shift();
      if (!pending) return;
      slot.current = pending;
      this.#busy(slot);
      slot.timer = setTimeout(() => {
        this.#finish(
          slot,
          failure(
            'render.timeout',
            `The design took longer than ${String(this.#options.timeoutMs)} ms to render`,
          ),
          true,
        );
      }, this.#options.timeoutMs);
      slot.child.send(pending.job);
    }
  }

  #finish(slot: Slot, result: DesignJobResult, replace: boolean): void {
    const pending = slot.current;
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = null;
    slot.current = null;
    if (replace) {
      this.#forget(slot);
      void this.#kill(slot);
    } else this.#idle(slot);
    pending?.resolve(result);
    this.#dispatch();
  }

  #forget(slot: Slot): void {
    const index = this.#slots.indexOf(slot);
    if (index !== -1) this.#slots.splice(index, 1);
  }

  async #kill(slot: Slot): Promise<void> {
    const { child } = slot;
    child.removeAllListeners('message');
    if (child.exitCode !== null || child.signalCode !== null) return;
    // An idle process is unref'd; waiting for its exit must still keep the parent alive.
    child.ref();
    await new Promise<void>((done) => {
      const finish = () => {
        clearTimeout(timer);
        child.unref();
        done();
      };
      const timer = setTimeout(finish, this.#options.killWaitMs);
      child.once('exit', finish);
      // A process that never started has no pid and will never exit.
      if (!child.kill('SIGKILL') && child.pid === undefined) finish();
    });
  }
}
