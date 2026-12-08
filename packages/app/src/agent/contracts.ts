import { createHash } from 'node:crypto';
import type { BlogRecord } from '../database.js';
import { canRecoverInitialSync } from '../database.js';
export { blogStateVersion as stateVersion } from '../database.js';

/** The agent API: V3 design files (ADR-027). */
export const AGENT_API = '/api/agent/v2';
/** The retired IR v2 API: only pairing and the session still answer, for older CLIs to log in. */
export const AGENT_API_V1 = '/api/agent/v1';
export const AGENT_TOKEN_SECONDS = 12 * 60 * 60;
export const PAIRING_SECONDS = 10 * 60;
export const AGENT_PERMISSION = 'draft:read-write';

export type AgentNextAction =
  | { action: 'connect'; reason?: 'initial_sync_recovery' }
  | { action: 'wait'; operationId: string }
  | { action: 'design' | 'identity' | 'selection' | 'sync' }
  | { action: 'open_editor'; reason?: 'deletion_in_progress' | 'draft_recovery_required' };

export function agentNextActions(
  blog: Pick<
    BlogRecord,
    'state' | 'sourceArtifactId' | 'draftArtifactId' | 'contentVersion'
  > | null,
  operationId: string | null,
): AgentNextAction[] {
  if (!blog) return [{ action: 'connect' }];
  if (blog.state === 'deleting') return [{ action: 'open_editor', reason: 'deletion_in_progress' }];
  if (operationId) return [{ action: 'wait', operationId }];
  if (canRecoverInitialSync(blog)) return [{ action: 'connect', reason: 'initial_sync_recovery' }];
  if (!blog.sourceArtifactId) return [{ action: 'open_editor', reason: 'draft_recovery_required' }];
  return [
    { action: 'design' },
    { action: 'identity' },
    { action: 'selection' },
    { action: 'sync' },
    { action: 'open_editor' },
  ];
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value;
}
export function requestHash(action: string, body: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify([action, canonical(body)]))
    .digest('hex');
}
