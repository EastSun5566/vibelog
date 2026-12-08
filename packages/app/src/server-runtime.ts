import { serve } from '@hono/node-server';
import type { ServerType } from '@hono/node-server';

type FetchCallback = Parameters<typeof serve>[0]['fetch'];

export function startHttpServer(
  fetch: FetchCallback,
  env: NodeJS.ProcessEnv = process.env,
): ServerType {
  const port = Number.parseInt(env.PORT ?? '3000', 10);
  const hostname = env.HOST ?? '127.0.0.1';

  console.log(`VibeLog SaaS listening on http://${hostname}:${String(port)}`);

  const server = serve({ fetch, port, hostname });
  addResponseBytes();
  return server;
}

const builtInResponse = globalThis.Response;

/**
 * The Node adapter (1.x) swaps the global Request and Response for lighter copies, which Hono's
 * own middleware relies on, but its Response has no `bytes()`: the built-in method then runs on
 * a foreign object and throws "Illegal invocation". Shiki calls it to load its WASM while a sync
 * or a publish imports the highlighter, so add it, reading through the proxied `arrayBuffer()`.
 */
function addResponseBytes(): void {
  const { prototype } = globalThis.Response;
  if (globalThis.Response === builtInResponse || Object.hasOwn(prototype, 'bytes')) return;
  Object.defineProperty(prototype, 'bytes', {
    configurable: true,
    writable: true,
    value: async function bytes(this: Response): Promise<Uint8Array> {
      return new Uint8Array(await this.arrayBuffer());
    },
  });
}

export async function closeHttpServer(server: ServerType): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}
