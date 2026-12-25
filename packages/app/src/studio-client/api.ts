import type {
  DesignRevision,
  Diagnostic,
  FileDiff,
  Generation,
  GenerationScope,
  PostToCheck,
  PreviewSessionView,
  ReadabilityReport,
  RevisionFiles,
  WorkspaceChange,
} from '@vibelog/core';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface ChangesResponse {
  ok: boolean;
  conflict: boolean;
  diagnostics: Diagnostic[];
  session: PreviewSessionView;
}

/** What publishing would do; the server's `StudioPublication`. */
export interface Publication {
  address: string;
  url: string;
  liveId: string | null;
  articles: number;
  articlesChanged: boolean;
  upToDate: boolean;
  verifyUrl: string | null;
}

async function request<T>(path: string, init: RequestInit = {}, accept: number[] = []): Promise<T> {
  const response = await fetch(new URL(path, document.baseURI), {
    ...init,
    headers: init.body ? { 'Content-Type': 'application/json' } : {},
    credentials: 'same-origin',
  });
  if (response.status === 204) return undefined as T;
  const body = (await response.json()) as T & { error?: string; code?: string };
  if (!response.ok && !accept.includes(response.status))
    throw new ApiError(response.status, body.code ?? null, body.error ?? response.statusText);
  return body;
}

const post = <T>(path: string, body: unknown, accept: number[] = []) =>
  request<T>(path, { method: 'POST', body: JSON.stringify(body) }, accept);

export const api = {
  open: (blogId: string) =>
    post<{ session: PreviewSessionView; previewBase: string }>('api/sessions', { blogId }),
  get: (id: string) => request<{ session: PreviewSessionView }>(`api/sessions/${id}`),
  /** 409 (conflict) and 422 (the design has errors) are answers, not failures. */
  changes: (id: string, expectedSequence: number, changes: WorkspaceChange[]) =>
    post<ChangesResponse>(`api/sessions/${id}/changes`, { expectedSequence, changes }, [409, 422]),
  /** The CSS in the policy's canonical form, or null when the draft is not valid yet. */
  styleDraft: (id: string, css: string) =>
    post<{ css: string | null }>(`api/sessions/${id}/style-draft`, { css }),
  navigate: (id: string, path: string) =>
    post<{ session: PreviewSessionView }>(`api/sessions/${id}/navigate`, { path }),
  save: (id: string, expectedSequence: number) =>
    post<{ revision: DesignRevision; session: PreviewSessionView }>(`api/sessions/${id}/save`, {
      expectedSequence,
    }),
  undo: (id: string, discard: boolean) =>
    post<{ session: PreviewSessionView }>(`api/sessions/${id}/undo`, { discard }),
  redo: (id: string, discard: boolean) =>
    post<{ session: PreviewSessionView }>(`api/sessions/${id}/redo`, { discard }),
  restore: (id: string, revisionId: string, discard: boolean) =>
    post<{ revision: DesignRevision; session: PreviewSessionView }>(`api/sessions/${id}/restore`, {
      revisionId,
      discard,
    }),
  readability: (id: string) =>
    request<ReadabilityReport & { sequence: number }>(`api/sessions/${id}/readability`),
  postsToCheck: (id: string) =>
    request<{ posts: PostToCheck[] }>(`api/sessions/${id}/posts-to-check`),
  history: (id: string) => request<{ revisions: DesignRevision[] }>(`api/sessions/${id}/history`),
  diff: (id: string, revisionId: string) =>
    request<{ files: FileDiff[] }>(`api/sessions/${id}/revisions/${revisionId}/diff`),
  /** What a revision changed, for its summary (ADR-041). */
  revisionFiles: (id: string, revisionId: string) =>
    request<RevisionFiles>(`api/sessions/${id}/revisions/${revisionId}/files`),
  discard: (id: string) => post<{ session: PreviewSessionView }>(`api/sessions/${id}/discard`, {}),
  generate: (id: string, prompt: string, discard: boolean, scope: GenerationScope | null = null) =>
    post<{ generation: Generation }>(`api/sessions/${id}/generations`, {
      prompt,
      discard,
      ...(scope ? { scope } : {}),
    }),
  publication: (blogId: string) =>
    request<{ publication: Publication }>(`api/blogs/${blogId}/publication`),
  publish: (blogId: string, expectedLiveId: string | null) =>
    post<{ operationId: string }>(`api/blogs/${blogId}/publication`, { expectedLiveId }),
  publishStatus: (operationId: string) =>
    request<{ status: 'queued' | 'running' | 'succeeded' | 'failed'; message: string }>(
      `api/publications/${operationId}`,
    ),
  generation: (id: string) => request<{ generation: Generation }>(`api/generations/${id}`),
  cancel: (id: string) => post<{ generation: Generation }>(`api/generations/${id}/cancel`, {}),
  accept: (id: string) => post<{ generation: Generation }>(`api/generations/${id}/accept`, {}),
  /** The generation's events; EventSource resumes after the last one it saw by itself. */
  events: (id: string) =>
    new EventSource(new URL(`api/generations/${id}/events`, document.baseURI)),
};
