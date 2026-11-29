import type { ArtifactStore } from './ports/artifact-store.js';

/** Cache is advisory: only a complete, ready artifact with an exact key may be reused. */
export async function findReusableBuild(
  store: ArtifactStore,
  candidates: readonly string[],
  identity: string,
  markerPath = 'build-identity.json',
): Promise<string | undefined> {
  // Read every marker at once (up to 30 small objects), then take the first match in order.
  const matches = await Promise.all(
    candidates.map(async (id) => {
      const marker = await store.readObject(id, markerPath).catch(() => null);
      if (!marker) return false;
      try {
        const value = (await new Response(marker.body).json()) as { identity?: unknown };
        return value.identity === identity;
      } catch {
        /* A damaged cache entry is a miss. */
        return false;
      }
    }),
  );
  const index = matches.indexOf(true);
  if (index >= 0) return candidates[index];
  return undefined;
}
