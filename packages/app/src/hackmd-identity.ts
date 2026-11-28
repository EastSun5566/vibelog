/**
 * Proves a writer owns a HackMD account: HackMD has no third-party sign-in, so the writer pastes a
 * personal API token and VibeLog asks HackMD whose it is. HackMD tokens carry full account
 * access, so the token is used for this one request only: never stored, logged or echoed.
 */

export class HackmdTokenError extends Error {
  constructor(readonly reason: 'invalid' | 'unavailable') {
    super(
      reason === 'invalid'
        ? 'HackMD did not accept this token. Create a new one and paste it again.'
        : 'HackMD couldn’t check the token. Try again soon.',
    );
    this.name = 'HackmdTokenError';
  }
}

export interface HackmdIdentityOptions {
  /** HackMD API v1 base, for example https://api.hackmd.io/v1 */
  apiUrl: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

export interface HackmdTokenIdentity {
  /** The account's own name, as in hackmd.io/@name. */
  userPath: string;
  /** Teams the account belongs to: their hackmd.io/@path and whether the account owns them. */
  teams: { path: string; owned: boolean }[];
}

/** Asks HackMD whose token this is, and which teams that account belongs to. */
export async function hackmdTokenIdentity(
  token: string,
  { apiUrl, fetch = globalThis.fetch, timeoutMs = 10_000 }: HackmdIdentityOptions,
): Promise<HackmdTokenIdentity> {
  let response: Response;
  try {
    response = await fetch(`${apiUrl.replace(/\/+$/u, '')}/me`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new HackmdTokenError('unavailable');
  }
  if (response.status === 401 || response.status === 403) throw new HackmdTokenError('invalid');
  if (!response.ok) throw new HackmdTokenError('unavailable');
  const body = (await response.json().catch(() => null)) as {
    id?: unknown;
    userPath?: unknown;
    teams?: unknown;
    Teams?: unknown;
  } | null;
  if (typeof body?.userPath !== 'string' || body.userPath.length === 0)
    throw new HackmdTokenError('unavailable');
  const teams = Array.isArray(body.teams)
    ? body.teams
    : Array.isArray(body.Teams)
      ? body.Teams
      : [];
  return {
    userPath: body.userPath,
    teams: teams.flatMap((team: unknown) => {
      const { path, ownerId } = (team ?? {}) as { path?: unknown; ownerId?: unknown };
      return typeof path === 'string' && path.length > 0
        ? [{ path, owned: typeof body.id === 'string' && ownerId === body.id }]
        : [];
    }),
  };
}
