import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAgentModel } from '../src/agent/model.js';
import {
  AiProviderRequestError,
  getAiProviderNames,
  resolveAiModel,
} from '../src/agent/providers.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** One model call as the agent makes it; resolves with the classified failure. */
async function failureOf(
  provider: string,
  modelId: string,
  signal = new AbortController().signal,
): Promise<AiProviderRequestError> {
  const call = createAgentModel(provider, modelId).call(
    { systemPrompt: 'Design a blog.', messages: [{ role: 'user', content: 'Hi', timestamp: 0 }] },
    { signal, sessionId: 'session-1' },
  );
  try {
    for await (const event of call.events) void event;
    const response = await call.events.result();
    if (response.stopReason !== 'error' && response.stopReason !== 'aborted')
      throw new Error('Expected the model call to fail');
    return call.failure(response.errorMessage ?? 'The model request failed');
  } catch (cause) {
    return call.failure(cause);
  }
}

function requestOf(input: Parameters<typeof fetch>[0], init?: RequestInit) {
  return {
    url: input instanceof Request ? input.url : String(input),
    headers: input instanceof Request ? input.headers : new Headers(init?.headers),
  };
}

describe('AI providers', () => {
  it('lists the built-in providers, the legacy Azure name and Ollama', () => {
    const names = getAiProviderNames();
    expect(names).toContain('opencode-go');
    expect(names).toContain('azure-openai-responses');
    expect(names).toContain('ollama');
  });

  it('refuses an unsupported provider or an unknown model', () => {
    expect(() => resolveAiModel('nope', 'model')).toThrow('Unsupported AI provider: nope');
    expect(() => resolveAiModel('opencode-go', 'no-such-model')).toThrow(
      'Unknown AI model: opencode-go@no-such-model',
    );
  });

  it('keeps the legacy Azure provider name mapped to the current catalog', () => {
    const [model] = getBuiltinModels('azure');
    expect(model).toBeDefined();
    if (!model) return;
    expect(resolveAiModel('azure-openai-responses', model.id).model).toEqual(
      resolveAiModel('azure', model.id).model,
    );
  });

  it('sends the session and user agent to OpenCode and classifies an HTTP failure', async () => {
    vi.stubEnv('OPENCODE_API_KEY', 'test-key');
    let sent: ReturnType<typeof requestOf> | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      sent = requestOf(input, init);
      return Promise.resolve(
        new Response(JSON.stringify({ error: { message: 'offline test' } }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });

    const failure = await failureOf('opencode-go', 'glm-5.3-flash');
    expect(failure).toBeInstanceOf(AiProviderRequestError);
    expect(failure).toMatchObject({ kind: 'http', retryable: true, status: 429 });
    // pi-ai 1.9 moved OpenCode Go from /zen/go to /inference/go/<protocol>.
    expect(sent?.url).toBe('https://opencode.ai/inference/go/openai/v1/chat/completions');
    expect(sent?.headers.get('x-opencode-session')).toBe('session-1');
    expect(sent?.headers.get('user-agent')).toBe('VibeLog');
    // No hidden retries: the agent decides what to do next.
    expect(globalThis.fetch).toHaveBeenCalledOnce();
  });

  it('honors the provider retry override header', async () => {
    vi.stubEnv('OPENCODE_API_KEY', 'test-key');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'retry elsewhere' } }), {
        status: 400,
        headers: { 'content-type': 'application/json', 'x-should-retry': 'true' },
      }),
    );
    expect(await failureOf('opencode-go', 'glm-5.3-flash')).toMatchObject({
      kind: 'http',
      retryable: true,
      status: 400,
    });
  });

  it('classifies network errors as retryable without exposing their details', async () => {
    vi.stubEnv('OPENCODE_API_KEY', 'test-key');
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('private transport detail'));
    const failure = await failureOf('opencode-go', 'glm-5.3-flash');
    expect(failure).toMatchObject({ kind: 'network', retryable: true });
    expect(failure.message).not.toContain('private transport detail');
  });

  it('reports a missing key as a configuration failure', async () => {
    vi.stubEnv('OPENCODE_API_KEY', '');
    const fetch = vi.spyOn(globalThis, 'fetch');
    expect(await failureOf('opencode-go', 'glm-5.3-flash')).toMatchObject({
      kind: 'configuration',
      retryable: false,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports a cancelled call as cancelled', async () => {
    vi.stubEnv('OPENCODE_API_KEY', 'test-key');
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    );
    const controller = new AbortController();
    const failure = failureOf('opencode-go', 'glm-5.3-flash', controller.signal);
    controller.abort();
    expect(await failure).toMatchObject({ kind: 'cancelled', retryable: false });
  });

  it('calls Ollama without requiring or sending an API key', async () => {
    let sent: ReturnType<typeof requestOf> | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      sent = requestOf(input, init);
      return Promise.resolve(
        new Response(JSON.stringify({ error: { message: 'offline test' } }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    const failure = await failureOf('ollama', 'gemma4:31b-cloud');
    expect(failure.kind).not.toBe('configuration');
    expect(sent?.url).toBe('http://localhost:11434/v1/chat/completions');
    expect(sent?.headers.has('authorization')).toBe(false);
  });
});
