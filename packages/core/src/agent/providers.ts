// Model providers for the design agent, through @earendil-works/pi-ai: VibeLog's provider names
// (the legacy Azure name, keyless local Ollama), request options and safe error classification.
import {
  createModels,
  createProvider,
  type Api,
  type Model,
  type Models,
  type MutableModels,
  type ProviderEnv,
  type ProviderStreams,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { builtinModels, getBuiltinProviders } from '@earendil-works/pi-ai/providers/all';

const OLLAMA_PROVIDER = 'ollama';
const OLLAMA_BASE_URL = 'http://localhost:11434/v1';
const KEYLESS_OLLAMA_TRANSPORT_KEY = 'ollama-local';
const OPENCODE_PROVIDERS = new Set(['opencode', 'opencode-go']);
const LEGACY_AZURE_PROVIDER = 'azure-openai-responses';
const VIBELOG_USER_AGENT = 'VibeLog';
function keylessOpenAICompletionsApi(): ProviderStreams {
  const api = openAICompletionsApi();
  const options = (input?: SimpleStreamOptions): SimpleStreamOptions => ({
    ...input,
    // OpenAI transport needs a key even for local providers; never send it to Ollama.
    apiKey: input?.apiKey ?? KEYLESS_OLLAMA_TRANSPORT_KEY,
    headers: { ...input?.headers, authorization: null },
  });
  return {
    stream: (model, context, input) => api.stream(model, context, options(input)),
    streamSimple: (model, context, input) => api.streamSimple(model, context, options(input)),
  };
}

function createOllamaProvider(modelId: string) {
  const baseUrl = process.env.OLLAMA_BASE_URL ?? OLLAMA_BASE_URL;
  const model: Model<'openai-completions'> = {
    id: modelId,
    name: `${modelId} (Ollama)`,
    api: 'openai-completions',
    provider: OLLAMA_PROVIDER,
    baseUrl,
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 32_000,
    compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
  };
  return createProvider({
    id: OLLAMA_PROVIDER,
    name: 'Ollama',
    baseUrl,
    auth: { apiKey: { name: 'Ollama', resolve: () => Promise.resolve({ auth: {} }) } },
    models: [model],
    api: keylessOpenAICompletionsApi(),
  });
}
function providerId(provider: string): string {
  return provider === LEGACY_AZURE_PROVIDER ? 'azure' : provider;
}
function defaultModels(provider: string, modelId: string): MutableModels {
  const models = provider === OLLAMA_PROVIDER ? createModels() : builtinModels();
  if (provider === OLLAMA_PROVIDER) models.setProvider(createOllamaProvider(modelId));
  return models;
}
function requestEnv(provider: string): ProviderEnv | undefined {
  const legacy = process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  return provider === 'google' && !process.env.GEMINI_API_KEY && legacy
    ? { GEMINI_API_KEY: legacy }
    : undefined;
}
function safeProviderError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const secrets = Object.entries(process.env).flatMap(([name, value]) =>
    value && value.length >= 8 && /(?:token|secret|api.?key|password)/i.test(name) ? [value] : [],
  );
  return secrets
    .reduce((output, secret) => output.replaceAll(secret, '[REDACTED]'), message)
    .replaceAll(/(?:sk-|Bearer\s+)[A-Za-z0-9._-]+/gi, '[REDACTED]')
    .slice(0, 500);
}
export type AiProviderFailureKind =
  | 'cancelled'
  | 'configuration'
  | 'http'
  | 'network'
  | 'timeout'
  | 'upstream';
interface AiProviderRequestErrorOptions extends ErrorOptions {
  kind?: AiProviderFailureKind;
  retryable?: boolean;
  status?: number;
}
export class AiProviderRequestError extends Error {
  readonly kind: AiProviderFailureKind;
  readonly retryable: boolean;
  readonly status?: number;
  constructor(message: string, options: AiProviderRequestErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.name = 'AiProviderRequestError';
    this.kind = options.kind ?? 'upstream';
    this.retryable = options.retryable ?? false;
    this.status = options.status;
  }
}
class AiProviderTimeoutError extends AiProviderRequestError {
  constructor(options?: ErrorOptions) {
    super('AI provider request timed out', { ...options, kind: 'timeout', retryable: true });
    this.name = 'AiProviderTimeoutError';
  }
}
export function getAiProviderNames(): string[] {
  return [...getBuiltinProviders(), LEGACY_AZURE_PROVIDER, OLLAMA_PROVIDER];
}

interface ProviderRequestMetadata {
  networkFailure: boolean;
  shouldRetry?: boolean;
  status?: number;
}
function requestMetadataFetch(metadata: ProviderRequestMetadata): typeof globalThis.fetch {
  const request = globalThis.fetch;
  return async (input, init) => {
    try {
      const response = await request(input, init);
      metadata.status = response.status;
      const shouldRetry = response.headers.get('x-should-retry');
      if (shouldRetry === 'true') metadata.shouldRetry = true;
      if (shouldRetry === 'false') metadata.shouldRetry = false;
      return response;
    } catch (error) {
      metadata.networkFailure = true;
      throw error;
    }
  };
}
function retryableStatus(status: number | undefined): boolean {
  return (
    status === 404 ||
    status === 408 ||
    status === 409 ||
    status === 429 ||
    (status !== undefined && status >= 500)
  );
}
function isTimeoutSignal(signal: AbortSignal): boolean {
  const reason: unknown = signal.reason;
  return (
    signal.aborted &&
    typeof reason === 'object' &&
    reason !== null &&
    (reason as Record<string, unknown>).name === 'TimeoutError'
  );
}
function providerRequestError(
  error: unknown,
  metadata: ProviderRequestMetadata,
  signal: AbortSignal,
): AiProviderRequestError {
  if (signal.aborted) {
    if (isTimeoutSignal(signal)) return new AiProviderTimeoutError({ cause: error });
    return new AiProviderRequestError('AI provider request was cancelled', {
      cause: error,
      kind: 'cancelled',
      retryable: false,
    });
  }
  const detail = safeProviderError(error);
  if (
    /no api key|provider is not configured|unknown ai model|unsupported ai provider/iu.test(detail)
  ) {
    return new AiProviderRequestError('AI provider configuration failed', {
      cause: error,
      kind: 'configuration',
      retryable: false,
      status: metadata.status,
    });
  }
  const retryable =
    metadata.shouldRetry ?? (metadata.networkFailure || retryableStatus(metadata.status));
  return new AiProviderRequestError(
    metadata.status === undefined
      ? 'AI provider request failed'
      : `AI provider request failed with HTTP ${String(metadata.status)}`,
    {
      cause: error,
      kind: metadata.networkFailure
        ? 'network'
        : metadata.status === undefined
          ? 'upstream'
          : 'http',
      retryable,
      status: metadata.status,
    },
  );
}

/**
 * The provider's model collection and model, with VibeLog's provider names (legacy Azure name,
 * keyless local Ollama). Throws for an unsupported provider or unknown model.
 */
export function resolveAiModel(
  name: string,
  modelId: string,
  models: Models = defaultModels(name, modelId),
): { models: Models; model: Model<Api> } {
  if (!getAiProviderNames().includes(name) && !models.getProvider(name))
    throw new Error(`Unsupported AI provider: ${name}`);
  const model = models.getModel(providerId(name), modelId);
  if (!model) throw new Error(`Unknown AI model: ${name}@${modelId}`);
  return { models, model };
}

/**
 * Request options for one model call with VibeLog's provider settings, and how to turn a failure
 * of that call into an `AiProviderRequestError` (kind, retryable, HTTP status; no secrets).
 */
export function aiRequest(
  name: string,
  sessionId: string,
  signal: AbortSignal,
): {
  options: SimpleStreamOptions;
  failure: (error: unknown) => AiProviderRequestError;
} {
  const metadata: ProviderRequestMetadata = { networkFailure: false };
  const openCode = OPENCODE_PROVIDERS.has(name);
  return {
    options: {
      temperature: 0.2,
      signal,
      env: requestEnv(name),
      ...(openCode
        ? {
            fetch: requestMetadataFetch(metadata),
            maxRetries: 0,
            sessionId,
            headers: { 'user-agent': VIBELOG_USER_AGENT },
          }
        : {}),
    },
    failure: (error) => providerRequestError(error, metadata, signal),
  };
}
