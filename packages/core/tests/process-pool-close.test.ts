import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

/** A child process as `fork` returns it, which never exits: as if it never started, or hangs. */
class StuckChild extends EventEmitter {
  readonly exitCode = null;
  readonly signalCode = null;
  readonly stderr = null;
  readonly channel = undefined;
  constructor(readonly pid: number | undefined) {
    super();
  }
  kill() {
    return this.pid !== undefined;
  }
  send() {
    return true;
  }
  ref() {
    return this;
  }
  unref() {
    return this;
  }
}

const children: StuckChild[] = [];
let nextPid: number | undefined;
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  fork: () => {
    const child = new StuckChild(nextPid);
    children.push(child);
    return child;
  },
}));

const { RenderProcessPool } = await import('../src/renderer/process-pool.js');

async function closeBusyPool(pid: number | undefined, killWaitMs: number): Promise<number> {
  nextPid = pid;
  const pool = new RenderProcessPool({ size: 1, timeoutMs: 60_000, killWaitMs });
  const job = pool.run({ kind: 'never-answered' } as never);
  const rejected = expect(job).rejects.toThrow('The renderer is closed');
  const started = performance.now();
  await pool.close();
  await rejected;
  return performance.now() - started;
}

describe('closing the render pool', () => {
  it('does not wait for a process that never started', async () => {
    expect(await closeBusyPool(undefined, 60_000)).toBeLessThan(1_000);
    expect(children.at(-1)?.pid).toBeUndefined();
  });

  it('stops waiting for a process that never exits after its limit', async () => {
    const elapsed = await closeBusyPool(4242, 100);
    expect(elapsed).toBeGreaterThanOrEqual(90);
    expect(elapsed).toBeLessThan(5_000);
  });
});
