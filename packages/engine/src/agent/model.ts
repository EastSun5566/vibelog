import type { AssistantMessageEventStream, Context, Models } from '@earendil-works/pi-ai';
import { aiRequest, resolveAiModel, type AiProviderRequestError } from '@vibelog/core';

/**
 * One model the design agent talks to. It wraps the provider adapter VibeLog already uses
 * (`@earendil-works/pi-ai` through `@vibelog/core`): provider names, keyless Ollama, request
 * options and error classification come from there.
 */
export interface AgentModel {
  provider: string;
  id: string;
  /** Whether the model takes image input (screenshots are only sent to those, Phase 6). */
  images: boolean;
  /** One model call; `failure` turns what went wrong into a safe, classified error. */
  call(
    context: Context,
    options: { signal: AbortSignal; sessionId: string },
  ): { events: AssistantMessageEventStream; failure: (error: unknown) => AiProviderRequestError };
}

/** A model from the built-in providers, or from `models` (tests pass a faux provider). */
export function createAgentModel(provider: string, modelId: string, models?: Models): AgentModel {
  const resolved = resolveAiModel(provider, modelId, models);
  return {
    provider,
    id: modelId,
    images: resolved.model.input.includes('image'),
    call(context, { signal, sessionId }) {
      const request = aiRequest(provider, sessionId, signal);
      return {
        events: resolved.models.stream(resolved.model, context, request.options),
        failure: request.failure,
      };
    },
  };
}
