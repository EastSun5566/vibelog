import { describe, expect, it } from 'vitest';
import { runInNewContext } from 'node:vm';
import { readFile } from 'node:fs/promises';
import { Hono } from 'hono';
import { agentNextActions, requestHash } from '../src/agent/contracts.js';
import {
  agentInstructions,
  authorizationPage,
  grantsPage,
  onboardingPrompt,
} from '../src/agent/views.js';
import type { AppSession } from '../src/auth.js';
import { loadAppConfig } from '../src/config.js';
import { guidePage, landingPage, loginPage } from '../src/views.js';

const session: AppSession = {
  id: 'session',
  user: { id: 'writer', email: 'writer@example.com', name: 'Writer' },
  csrfToken: 'csrf-test',
  expiresAt: '2099-01-01',
};
async function htmlOf(content: ReturnType<typeof loginPage>) {
  return (await new Hono().get('/', (c) => c.html(content)).request('/')).text();
}

describe('agent design contract', () => {
  it('fingerprints object fields independent of order but preserves array order and action', () => {
    expect(requestHash('design', { a: 1, b: 2 })).toBe(requestHash('design', { b: 2, a: 1 }));
    expect(requestHash('design', [1, 2])).not.toBe(requestHash('design', [2, 1]));
    expect(requestHash('design', {})).not.toBe(requestHash('sync', {}));
  });
  it('derives bounded next actions without interpreting failure messages or changing the blog', () => {
    const empty = {
      state: 'failed' as const,
      sourceArtifactId: null,
      contentVersion: 0,
    };
    const ready = { ...empty, sourceArtifactId: 'private-source' };
    expect(agentNextActions(null, null)).toEqual([{ action: 'connect' }]);
    expect(agentNextActions(empty, 'operation')).toEqual([
      { action: 'wait', operationId: 'operation' },
    ]);
    expect(agentNextActions(empty, null)).toEqual([
      { action: 'connect', reason: 'initial_sync_recovery' },
    ]);
    // A blog synced once that lost its source cannot be designed until it syncs again.
    expect(agentNextActions({ ...empty, contentVersion: 1 }, null)).toEqual([
      { action: 'open_editor', reason: 'draft_recovery_required' },
    ]);
    expect(agentNextActions(ready, null)).toEqual(
      ['design', 'identity', 'selection', 'sync', 'open_editor'].map((action) => ({ action })),
    );
    expect(agentNextActions({ ...ready, state: 'deleting' }, 'operation')).toEqual([
      { action: 'open_editor', reason: 'deletion_in_progress' },
    ]);
    expect(ready).toEqual({
      state: 'failed',
      sourceArtifactId: 'private-source',
      contentVersion: 0,
    });
    expect(JSON.stringify(agentNextActions(ready, null))).not.toContain('private-');
  });
  it('pins the scoped CLI and keeps publishing human-controlled', () => {
    expect(onboardingPrompt('https://vibelog.org', '1.0.0')).toContain('@vibelog/cli@1.0.0');
    const instructions = agentInstructions('https://vibelog.org', '1.0.0');
    for (const text of [
      'Do not print',
      'Run `status` first',
      'Read `context` before',
      'network or secure-storage error',
      'reuse it even when a later operation failed',
      'Run `sync` only when the human requests',
      'without asking for an extra',
      'not shell commands',
      'confirm the draft is ready with no active operation',
      'https://vibelog.org/api/agent/v2',
      // Updating after new HackMD notes reports what changed and publishes only on request.
      '## Update the blog after new HackMD notes',
      'report publication.changes',
      'must be public and published on HackMD',
      'publish my new notes',
      'A request only to sync or refresh stops at the draft handoff',
    ])
      expect(instructions).toContain(text);
    expect(instructions).not.toContain('/api/agent/v1');
    // A changes_pending publication always itemizes its changes.
    expect(instructions).not.toContain('Without `changes`');
    expect(instructions).not.toContain('IR');
    expect(onboardingPrompt('https://vibelog.org', '1.0.0')).toContain(
      'if I have no blog, ask only for my public HackMD username and send me to https://vibelog.org/@<username>/edit',
    );
  });
  it('explains the authorization handoff without changing normal email login', async () => {
    const input = { github: false, google: false, returnTo: '/agent/authorize?code=AABBCCDDEE' };
    expect(await htmlOf(loginPage(input))).toContain('Sign in first, then approve');
    const sent = await htmlOf(loginPage({ ...input, sent: true }));
    expect(sent).toContain('Open the link to sign in, then approve');
    expect(sent).not.toContain('name="email"');
    expect(sent).toContain('returnTo=%2Fagent%2Fauthorize%3Fcode%3DAABBCCDDEE');
    const plain = await htmlOf(loginPage({ github: false, google: false }));
    expect(plain).toContain('Email me a sign-in link');
    expect(plain).not.toContain('We’ll email you a one-time sign-in link.');
    expect(await htmlOf(loginPage({ ...input, returnTo: 'https://example.com' }))).not.toContain(
      'Sign in first, then approve',
    );
  });
  it('resumes login without waiting and never guesses setup identity', () => {
    const text = agentInstructions('https://vibelog.org', '1.0.0');
    for (const part of [
      'same `login --no-wait`',
      'nohup',
      'ask only for the public HackMD username. Never guess it',
      'https://vibelog.org/@<profile>/edit',
      'Never ask for or handle that token yourself',
      '`claim_required`',
      'the unchanged HackMD username',
      'latest stateVersion',
      'Do not create a replacement operation',
      // Publishing stops at an unconfirmed HackMD account instead of retrying.
      '`hackmd_verification_required`',
    ])
      expect(text).toContain(part);
    expect(onboardingPrompt('https://vibelog.org', '1.0.0')).toContain('Never guess');
  });
  it('asks for combined approval and an immediate preview handoff', () => {
    const text = agentInstructions('https://vibelog.org', '1.0.0');
    for (const part of [
      'canPublish false',
      'at the start',
      '--draft-only',
      'original pending scope',
      'Finish that request first',
      'after every successful connect, sync or design',
      'clickable `editorUrl`',
      'postCounts.selected / postCounts.total',
      "human's language",
      '2–3 actual changes',
      'Never describe pending or failed work as success',
    ]) {
      expect(text.toLowerCase()).toContain(part.toLowerCase());
    }
    expect(text).not.toContain('--allow-publish');
    expect(onboardingPrompt('https://vibelog.org', '1.0.0')).toContain(
      'Upgrade an existing draft-only grant',
    );
  });
  it('explains design changes as files against a revision, validated before they are saved', () => {
    const text = agentInstructions('https://vibelog.org', '1.0.0');
    for (const part of [
      'Run `guide` once',
      'Run `design` to read the saved draft files and their `revisionId`',
      'preserve page structure',
      '`oldText` occurs exactly once',
      'it saves nothing',
      'there is no operation to wait for',
      'the draft design changed, for example in the Studio',
      'Never modify article content',
    ])
      expect(text).toContain(part);
  });
  it('uses executable matching request envelopes in public instructions and the CLI README', async () => {
    const texts = [
      agentInstructions('https://vibelog.org', '1.0.0'),
      await readFile(new URL('../../cli/README.md', import.meta.url), 'utf8'),
    ];
    const changes = [
      { type: 'replace', path: 'styles/theme.css', oldText: '--accent', newText: '--accent-1' },
    ];
    const revisionId = '11111111-1111-4111-8111-111111111111';
    for (const text of texts) {
      const code = /```js\n([\s\S]*?)\n```/u.exec(text)?.[1];
      if (!code) throw new Error('Missing executable request examples');
      const bodies = runInNewContext(`${code}; ({ validationInput, submissionInput })`, {
        changes,
        design: { revisionId, files: {} },
        context: { stateVersion: 'current-state' },
      }) as { validationInput: string; submissionInput: string };
      expect(JSON.parse(bodies.validationInput)).toEqual({ baseRevisionId: revisionId, changes });
      expect(JSON.parse(bodies.submissionInput)).toEqual({
        stateVersion: 'current-state',
        baseRevisionId: revisionId,
        changes,
      });
    }
  });
  it.each([
    ['pending', 'Authorize your agent'],
    ['approved', 'Draft access approved'],
    ['consumed', 'Agent connected'],
    ['denied', 'Access denied'],
    ['expired', 'Request expired'],
  ] as const)('renders real %s authorization state', async (status, title) => {
    const html = await htmlOf(
      authorizationPage(session, { canPublish: false, userCode: 'AABBCCDDEE', status }),
    );
    expect(html).toContain(`<h1>${title}</h1>`);
    expect(html).toContain('writer@example.com');
    if (status === 'pending') {
      expect(html).toContain('Use a different account');
      expect(html).toContain('action="/auth/logout"');
      expect(html).toContain('value="/agent/authorize?code=AABBCCDDEE"');
      expect(html).toContain('value="csrf-test"');
    } else expect(html).not.toContain('action="/agent/authorize"');
    if (status === 'approved') {
      expect(html).toContain('You review the draft before anything is published');
      expect(html).not.toContain('detects approval automatically');
    }
  });
  it('shows publishing consent only for the saved pairing scope', async () => {
    const html = await htmlOf(
      authorizationPage(session, { userCode: 'AABBCCDDEE', status: 'pending', canPublish: true }),
    );
    expect(html).toContain('Authorize draft and publishing access');
    expect(html).toContain('publish your blog when you ask');
    expect(html).not.toContain('name="canPublish"');
    expect(
      await htmlOf(
        authorizationPage(session, {
          userCode: 'AABBCCDDEE',
          status: 'approved',
          canPublish: true,
        }),
      ),
    ).toContain('Draft and publishing access approved');
    const current = agentInstructions('https://vibelog.org', '1.0.0');
    for (const text of [
      'postCounts.selected',
      'publicUrl is null',
      'Publish only on an explicit request',
      'not proof of a human request',
      'Do not retry with new keys',
    ])
      expect(current).toContain(text);
  });
  it('does not claim unavailable requests were approved and shares the prompt with signed-in users', async () => {
    const unavailable = await htmlOf(authorizationPage(session, null));
    expect(unavailable).toContain('Request unavailable');
    expect(unavailable).not.toContain('Draft access approved');
    const prompt = onboardingPrompt('https://vibelog.org', '1.0.0');
    const grants = await htmlOf(grantsPage(session, [], prompt));
    expect(grants).toContain('data-copy-agent-prompt');
    expect(grants).toContain('/assets/client.js');
    expect(grants).toContain('@vibelog/cli@1.0.0');
    // The prompt shows at once; only deleting the account is folded away, after it.
    expect(grants.match(/<details/gu)).toHaveLength(1);
    expect(grants).toMatch(/id="agent-prompt"[\s\S]*<details[^>]*danger-zone/u);
    expect(grants).not.toContain('View prompt');
    expect(await htmlOf(grantsPage(session, []))).not.toContain('data-copy-agent-prompt');
  });
  it('authorizes the onboarding client with the analytics CSP nonce', async () => {
    const app = new Hono().get('/', (c) =>
      c.html(
        guidePage(
          'vibelog.org',
          undefined,
          { measurementId: 'G-TEST123', nonce: 'test-csp-nonce' },
          onboardingPrompt('https://vibelog.org', '1.0.0'),
        ),
      ),
    );
    const html = await (await app.request('/')).text();
    expect(html).toContain('<script type="module" src="/assets/client.js" nonce="test-csp-nonce">');
    expect(html).toContain('nonce="test-csp-nonce" data-analytics-loader');
  });
  it('keeps the slogan and shows a domain swap example for the configured host', async () => {
    const html = await htmlOf(landingPage('vibelog.org'));
    expect(html).toContain('Keep writing in HackMD.');
    expect(html).toContain('Publish a real blog.');
    expect(html).toContain('<code>hackmd.io/@you</code>');
    expect(html).toContain('<code>vibelog.org/@you</code>');
    expect(await htmlOf(landingPage('localhost:3000'))).toContain(
      '<code>localhost:3000/@you</code>',
    );
    expect(html).not.toContain('data-copy-agent-prompt');
    expect(html).not.toContain('/assets/client.js');
    expect(html).toContain('aria-label="VibeLog source code on GitHub"');
    expect(html).toContain('href="/guide"');
    expect(html).toContain('href="/auth/login"');
  });
  it('keeps the agent prompt as a direct entry in the guide, with manual login and no-JS access', async () => {
    const html = await htmlOf(
      guidePage(
        'vibelog.org',
        undefined,
        undefined,
        onboardingPrompt('https://vibelog.org', '1.0.0'),
      ),
    );
    expect(html).toContain('Copy<span class="visually-hidden"> agent prompt</span>');
    expect(html).toContain('href="/auth/login"');
    expect(html).toMatch(/id="blog-features"[\s\S]*id="coding-agent"[\s\S]*id="agent-prompt"/u);
    expect(html).toContain('readonly');
    expect(html).toContain('@vibelog/cli@1.0.0');
    expect(html).toContain('<textarea id="agent-prompt" readonly');
    expect(html).not.toContain('View prompt');
    expect(html).not.toContain('<details');
    for (const tagline of ['Design with AI', 'Review privately', 'Publish when ready']) {
      expect(html).not.toContain(tagline);
    }
    expect(html).not.toContain('auth-kicker');
    expect(html.match(/data-copy-agent-prompt/gu) ?? []).toHaveLength(1);
  });
  it('explains first publish, updates and the default public preview', async () => {
    const html = await htmlOf(guidePage('vibelog.org'));
    expect(html.match(/<h2 /gu) ?? []).toHaveLength(3);
    for (const text of [
      'id="first-release"',
      'id="updates"',
      'id="blog-features"',
      '<code>vibelog.org/@you</code>',
      'Claim this blog',
      'HackMD API token',
      'VibeLog imports only public, published HackMD notes',
      '<strong>Publish</strong>',
      'Sync now',
      'Publish changes',
      'Restore live',
      'Public previews use the default design',
      'RSS',
      'sitemap',
      'llms.txt',
      'Markdown copy of each post',
    ]) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain('id="coding-agent"');
    expect(await htmlOf(guidePage('vibelog.org', session))).toContain('href="/dashboard"');
  });
  it('keeps the onboarding entry disabled unless an explicit stable CLI version is configured', async () => {
    const env = {
      DATABASE_URL: 'postgresql://unused',
      BETTER_AUTH_SECRET: 'local-test-secret-at-least-32-characters',
      OBJECT_STORE_ENDPOINT: 'https://unused.example.com',
      OBJECT_STORE_BUCKET: 'unused',
      OBJECT_STORE_ACCESS_KEY_ID: 'unused',
      OBJECT_STORE_SECRET_ACCESS_KEY: 'unused',
      RESEND_API_KEY: 'unused',
      EMAIL_FROM: 'login@example.com',
    };
    expect(loadAppConfig(env).agentCliVersion).toBeUndefined();
    const app = new Hono()
      .get('/', (c) => c.html(guidePage('vibelog.org')))
      .get('/enabled', (c) =>
        c.html(
          guidePage(
            'vibelog.org',
            undefined,
            undefined,
            onboardingPrompt('https://vibelog.org', '1.0.0'),
          ),
        ),
      );
    expect(await (await app.request('/')).text()).not.toContain('data-copy-agent-prompt');
    expect(loadAppConfig({ ...env, VIBELOG_AGENT_CLI_VERSION: '1.0.0' }).agentCliVersion).toBe(
      '1.0.0',
    );
    expect(await (await app.request('/enabled')).text()).toContain('@vibelog/cli@1.0.0');
    expect(() => loadAppConfig({ ...env, VIBELOG_AGENT_CLI_VERSION: 'latest' })).toThrow(
      'pinned stable version',
    );
  });
});
