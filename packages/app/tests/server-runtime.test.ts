import { describe, expect, it } from 'vitest';
import { closeHttpServer, startHttpServer } from '../src/server-runtime.js';

describe('startHttpServer', () => {
  it('leaves a global Response whose bytes() works, as Shiki needs', async () => {
    const server = startHttpServer(() => new Response('ok'), { PORT: '0', HOST: '127.0.0.1' });
    try {
      // What Shiki does to load its inlined WASM during an import or a publish.
      const stream = new Blob([new Uint8Array([1, 2, 3])]).stream();
      expect([...(await new Response(stream).bytes())]).toEqual([1, 2, 3]);
    } finally {
      await closeHttpServer(server);
    }
  });
});
