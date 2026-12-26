import { expect, test, type APIRequestContext, type Page, type Response } from '@playwright/test';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { CliProcessResult, CliProcessState } from './cli-process.js';

// These tests share one stack: the first claims `alice`, later tests expect it taken, and
// magic links are rate-limited per email. A retry would fail on that leftover state and
// hide the original error, so failures are kept as-is with their trace instead.
test.describe.configure({ retries: 0 });

/** The CLI version the stack pins (`VIBELOG_AGENT_CLI_VERSION`); agents are shown it. */
const CLI_VERSION = '1.0.0';

async function runCliProcess(
  args: string[],
  state: CliProcessState = { credentials: null, pairing: null },
  input?: string,
): Promise<CliProcessResult> {
  return new Promise((resolve, reject) => {
    const child = fork(fileURLToPath(new URL('./cli-process.ts', import.meta.url)), {
      execArgv: [],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error('CLI test process timed out.'));
    }, 40_000);
    let result: CliProcessResult | undefined;
    child.once('error', () => {
      clearTimeout(timeout);
      reject(new Error('CLI test process failed.'));
    });
    child.once('message', (value: CliProcessResult) => {
      result = value;
    });
    child.once('exit', (code) => {
      clearTimeout(timeout);
      if (code === 0 && result) resolve(result);
      else reject(new Error('CLI test process failed.'));
    });
    child.send({ args, state, input });
  });
}

interface MailpitMessageSummary {
  ID?: string;
  To?: { Address?: string }[];
}
interface MailpitMessage {
  Text?: string;
}

async function requestMagicLink(
  page: Page,
  request: APIRequestContext,
  mailpitUrl: string,
  email: string,
  returnTo = '',
): Promise<string> {
  const login = await page.goto(
    returnTo ? `/auth/login?returnTo=${encodeURIComponent(returnTo)}` : '/auth/login',
  );
  expect(login?.headers()['cache-control']).toBe('private, no-store');
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalOverflow(page);
  await expect(page.getByLabel('Email')).toHaveCSS('font-size', '16px');
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByLabel('Email').fill(email);
  await page.getByRole('button', { name: 'Email me a sign-in link' }).click();
  await expect(page).toHaveURL(/\/auth\/login\?sent=1(?:&returnTo=.*)?$/u);
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  await expect(page.getByRole('status')).toContainText(`We sent a sign-in link to ${email}.`);
  await expect(page.getByLabel('Email')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Use a different email' })).toBeVisible();

  // The newest message to this address: other tests share the mailbox.
  let messageId: string | undefined;
  await expect
    .poll(async () => {
      const response = await request.get(`${mailpitUrl}/api/v1/messages?start=0&limit=50`);
      if (!response.ok()) return undefined;
      const body = (await response.json()) as { messages?: MailpitMessageSummary[] };
      messageId = (body.messages ?? []).find((message) =>
        message.To?.some((to) => to.Address === email),
      )?.ID;
      return messageId;
    })
    .toBeTruthy();

  const response = await request.get(
    `${mailpitUrl}/api/v1/message/${encodeURIComponent(messageId ?? '')}`,
  );
  expect(response.ok()).toBe(true);
  const message = (await response.json()) as MailpitMessage;
  const magicLink = /https?:\/\/[^\s<"]+\/api\/auth\/magic-link\/verify[^\s<"]*/u.exec(
    message.Text ?? '',
  )?.[0];
  expect(magicLink).toBeTruthy();
  return magicLink ?? '';
}

/** Claims a HackMD profile through /@name/edit; the fixture accepts the token "token-for-<name>". */
async function claimBlog(page: Page, hackmd: string, handle: string, language = 'en') {
  await page.goto(`/@${hackmd}/edit`);
  await expect(page.getByRole('heading', { name: `Claim @${hackmd}` })).toBeVisible();
  await page.getByLabel(`HackMD API token for @${hackmd}`).fill(`token-for-${hackmd}`);
  await page.getByLabel('Blog address').fill(handle);
  await page.getByLabel('Blog language').selectOption(language);
  await page.getByRole('button', { name: 'Verify and create a draft' }).click();
  await expect(page).toHaveURL(/\/dashboard(?:\?|$)/u, { timeout: 120_000 });
}

/**
 * Loads a URL on a blog's own host in a separate tab. The browser maps those hosts to this
 * machine; the test runner's own requests might not resolve them.
 */
async function visit(
  page: Page,
  url: string,
): Promise<{ status: number; headers: Record<string, string>; text: string }> {
  const tab = await page.context().newPage();
  try {
    const response: Response | null = await tab.goto(url);
    return {
      status: response?.status() ?? 0,
      headers: response?.headers() ?? {},
      text: (await response?.text()) ?? '',
    };
  } finally {
    await tab.close();
  }
}

/** The content-hashed theme stylesheet a blog's home page links to. */
async function themeStylesheet(page: Page, home: string): Promise<string | undefined> {
  const { text } = await visit(page, home);
  return /href="(\/assets\/theme\.[0-9a-f]+\.css)"/u.exec(text)?.[1];
}

/**
 * Publishes from the dashboard and waits until the live release is the draft. The dashboard
 * follows the operation and refreshes itself in place, without reloading the page.
 */
async function publishFromDashboard(page: Page, label: string): Promise<void> {
  const button = page.getByRole('button', { name: label });
  await expect(button).toBeEnabled({ timeout: 120_000 });
  await page.evaluate(() => {
    (window as typeof window & { __vibelogSentinel?: string }).__vibelogSentinel = 'stable';
  });
  await button.click();
  await expect(page.locator('[data-publication-state]')).toHaveAttribute(
    'data-publication-state',
    'live',
    {
      timeout: 120_000,
    },
  );
  expect(
    await page.evaluate(
      () => (window as typeof window & { __vibelogSentinel?: string }).__vibelogSentinel,
    ),
  ).toBe('stable');
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const dimensions = await page.evaluate(() => ({
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.clientWidth + 1);
}

async function openDisclosure(page: Page, key: string): Promise<void> {
  const details = page.locator(`details[data-disclosure-key="${key}"]`);
  // A partial refresh can restore remembered disclosures at the same moment, so retry until open.
  await expect(async () => {
    if (!(await details.evaluate((node) => (node as HTMLDetailsElement).open)))
      await details.locator(':scope > summary').click();
    expect(await details.evaluate((node) => (node as HTMLDetailsElement).open)).toBe(true);
  }).toPass({ timeout: 10_000 });
  // The body then expands for 150 ms (basecoat transitions ::details-content). A click during it
  // can press on a control and release once the layout has moved, which fires no click at all.
  await expect
    .poll(() => details.evaluate((node) => getComputedStyle(node, '::details-content').opacity))
    .toBe('1');
}

test('publishes a fixture HackMD blog through the complete local stack', async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(480_000);
  const browserErrors: string[] = [];
  const searchErrors: string[] = [];
  let analyticsScriptRequests = 0;
  page.on('pageerror', (error) => browserErrors.push(error.message));
  page.on('console', (message) => {
    if (
      message.type() === 'error' &&
      /Pagefind|WebAssembly|Content Security Policy/iu.test(message.text())
    )
      searchErrors.push(message.text());
  });
  await page.route('https://www.googletagmanager.com/gtag/js**', async (route) => {
    analyticsScriptRequests += 1;
    await route.fulfill({ contentType: 'text/javascript', body: '' });
  });
  const mailpitUrl = process.env.E2E_MAILPIT_URL;
  if (!mailpitUrl) throw new Error('E2E_MAILPIT_URL is required');

  const clientResponse = await request.get('/assets/client.js');
  expect(clientResponse.ok()).toBe(true);
  expect(clientResponse.headers()['content-type']).toContain('text/javascript');
  const analyticsResponse = await request.get('/assets/analytics.js');
  expect(analyticsResponse.ok()).toBe(true);
  expect(analyticsResponse.headers()['content-type']).toContain('text/javascript');
  const logoResponse = await request.get('/assets/logo.svg');
  expect(logoResponse.ok()).toBe(true);
  expect(logoResponse.headers()['content-type']).toContain('image/svg+xml');

  const landingResponse = await page.goto('/');
  const appUrl = new URL(page.url());
  expect(landingResponse?.headers()['content-security-policy']).toContain("script-src 'nonce-");
  expect(landingResponse?.headers()['content-security-policy']).toContain("'strict-dynamic'");
  expect(landingResponse?.headers()['content-security-policy']).toContain(
    'https://*.google-analytics.com',
  );
  await expect(
    page.getByRole('heading', { name: 'Keep writing in HackMD. Publish a real blog.' }),
  ).toBeVisible();
  await expect(page.locator('.app-brand svg')).toBeVisible();
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute('href', '/assets/logo.svg');
  expect((await page.request.get('/assets/logo.svg')).status()).toBe(200);
  await expect(page.locator('.landing-example code')).toHaveText([
    'hackmd.io/@you',
    `${appUrl.host}/@you`,
  ]);
  await expect(page.getByRole('button', { name: 'Copy agent prompt' })).toHaveCount(0);
  await expect(page.locator('.look')).toHaveCount(3);
  await expect(page.getByRole('link', { name: 'Sign in to start' })).toHaveAttribute(
    'href',
    '/auth/login',
  );
  // The form accepts a pasted profile URL and opens that profile's preview.
  const tryResponse = await request.get('/try?hackmd=https%3A%2F%2Fhackmd.io%2F%40alice-hackmd', {
    maxRedirects: 0,
  });
  expect(tryResponse.status()).toBe(303);
  expect(tryResponse.headers().location).toBe('/@alice-hackmd');
  expect(
    (await request.get('/try?hackmd=%3Cscript%3E', { maxRedirects: 0 })).headers().location,
  ).toBe('/');
  // Agent discovery documents are public, typed and cacheable on the app origin.
  const discovery = {
    '/llms.txt': 'text/plain',
    '/.well-known/api-catalog': 'application/linkset+json',
    '/openapi.json': 'application/json',
    '/.well-known/agent-skills/index.json': 'application/json',
  };
  for (const [path, type] of Object.entries(discovery)) {
    const response = await request.get(path);
    expect(response.status(), path).toBe(200);
    expect(response.headers()['content-type'], path).toContain(type);
    expect(response.headers()['cache-control'], path).toBe('public, max-age=3600');
  }
  const openapi = (await (await request.get('/openapi.json')).json()) as {
    openapi: string;
    paths: Record<string, unknown>;
  };
  expect(openapi.openapi).toBe('3.1.0');
  expect(Object.keys(openapi.paths)).toEqual(
    expect.arrayContaining(['/context', '/design', '/design/validate', '/design/guide']),
  );
  const skills = (await (await request.get('/.well-known/agent-skills/index.json')).json()) as {
    skills: { url: string }[];
  };
  const skill = await request.get(skills.skills[0].url);
  expect(skill.headers()['content-type']).toContain('text/markdown');
  expect(await skill.text()).toContain(`@vibelog/cli@${CLI_VERSION}`);
  const sourceLink = page.getByRole('link', { name: 'VibeLog source code on GitHub' });
  await expect(sourceLink).toHaveAttribute('href', 'https://github.com/EastSun5566/vibelog');
  await expect(sourceLink).toHaveAttribute('target', '_blank');
  await expect(sourceLink).toHaveAttribute('rel', 'noreferrer');
  await page.setViewportSize({ width: 320, height: 820 });
  await expectNoHorizontalOverflow(page);
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page.locator('#main-content')).toBeFocused();
  await page.setViewportSize({ width: 1280, height: 720 });
  const analyticsConsent = page.getByRole('region', { name: 'Allow Google Analytics?' });
  await expect(analyticsConsent).toBeVisible();
  expect(analyticsScriptRequests).toBe(0);
  await analyticsConsent.getByRole('button', { name: 'No thanks' }).click();
  await expect(analyticsConsent).toBeHidden();
  expect(analyticsScriptRequests).toBe(0);
  await page.getByRole('button', { name: 'Analytics settings' }).click();
  await analyticsConsent.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect.poll(() => analyticsScriptRequests).toBe(1);
  await page.screenshot({ path: testInfo.outputPath('landing-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('landing-mobile.png'), fullPage: true });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.evaluate(() => {
    document.documentElement.style.zoom = '2';
  });
  await expectNoHorizontalOverflow(page);
  await page.evaluate(() => {
    document.documentElement.style.zoom = '';
  });
  // gtag.js ignores array commands, so a page view is only sent for Arguments objects.
  expect(
    await page.evaluate(() =>
      (window as typeof window & { dataLayer?: unknown[] }).dataLayer?.map((entry) =>
        Object.prototype.toString.call(entry),
      ),
    ),
  ).toEqual(expect.arrayContaining(['[object Arguments]']));
  expect(
    await page.evaluate(() =>
      (window as typeof window & { dataLayer?: unknown[] }).dataLayer?.some(Array.isArray),
    ),
  ).toBe(false);
  await expect(analyticsConsent).toBeHidden();
  await page.goto('/guide');
  await expect.poll(() => analyticsScriptRequests).toBe(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalOverflow(page);
  await expect(page.locator('#first-release')).toHaveText('Publish your first blog');
  await page.setViewportSize({ width: 1280, height: 720 });

  const magicLink = await requestMagicLink(page, request, mailpitUrl, 'writer@example.com');
  const analyticsRequestsBeforeSignIn = analyticsScriptRequests;
  await page.goto(magicLink);
  await expect(page).toHaveURL(/\/onboarding$/u);
  await expect(page.locator('#hackmd-claim-hint')).toHaveText(
    `hackmd.io/@you becomes ${appUrl.host}/@you`,
  );
  await expect(page.locator('[data-analytics-loader]')).toHaveCount(0);
  expect(analyticsScriptRequests).toBe(analyticsRequestsBeforeSignIn);
  // A new writer starts from their HackMD username and confirms it on /@name/edit.
  await page.getByLabel('Your HackMD username').fill('alice-hackmd');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page).toHaveURL(/\/@alice-hackmd\/edit$/u);
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalOverflow(page);
  await expect(page.getByLabel('Blog address')).toHaveCSS('font-size', '16px');
  await page.screenshot({ path: testInfo.outputPath('claim-mobile.png'), fullPage: true });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.evaluate(() => {
    document.documentElement.style.zoom = '2';
  });
  await expectNoHorizontalOverflow(page);
  await page.evaluate(() => {
    document.documentElement.style.zoom = '';
  });
  await expect(page.getByLabel('Blog address')).toHaveValue('alice-hackmd');
  await page.getByLabel('Blog address').fill('alice');
  await expect(page.locator('[data-blog-hostname]')).toHaveText(`alice.${appUrl.host}`);
  await expect(page.getByLabel('Blog language')).toHaveValue('en');
  await expect(page.getByLabel('Blog language').locator('option')).toHaveCount(12);
  await page.getByLabel('Blog language').selectOption({ label: 'English (US)' });
  await page.getByLabel('HackMD API token for @alice-hackmd').fill('token-for-alice-hackmd');
  await page.getByRole('button', { name: 'Verify and create a draft' }).click();

  // The dashboard: a status card with the next step, then the design and the articles.
  await expect(page).toHaveURL(/\/dashboard(?:\?|$)/u, { timeout: 120_000 });
  await expect(page.getByRole('heading', { name: "Alice Writer's blog" })).toBeVisible();
  await expect(page.locator('[data-publication-state]')).toHaveAttribute(
    'data-publication-state',
    'draft',
  );
  for (const [id, name] of [
    ['design-title', 'Look & feel'],
    ['content-title', 'Articles'],
  ])
    await expect(page.locator(`#${id}`)).toHaveText(name);
  await expect(page.getByRole('link', { name: '@alice-hackmd on HackMD' })).toHaveAttribute(
    'href',
    'https://hackmd.io/@alice-hackmd',
  );
  await expect(page.getByRole('button', { name: 'Publish' })).toBeEnabled({
    timeout: 120_000,
  });
  await expect(page.getByText('Default design', { exact: true })).toBeVisible();
  await expect(page.getByText('2 of 2 included')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalOverflow(page);
  await page.setViewportSize({ width: 1280, height: 720 });
  const publicSiteUrl = `${appUrl.protocol}//alice.${appUrl.host}`;
  const publishDestination = page.locator('#publish .publish-destination');
  await expect(publishDestination).toHaveText(`alice.${appUrl.host}`);
  await expect(publishDestination.getByRole('link')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Download site ZIP' })).toHaveCount(0);

  // The Studio previews the draft on the preview origin, page by page.
  await page.getByRole('link', { name: 'Open Studio' }).click();
  await expect(page).toHaveURL(/\/studio\/$/u);
  await expect(page.locator('.studio-status')).toHaveText('Saved', { timeout: 60_000 });
  // The Style tab reads the default design's variables as the Classic theme.
  await page.getByRole('tab', { name: 'Style' }).click();
  await expect(page.getByRole('button', { name: 'Classic', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.getByRole('button', { name: 'Sans', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  const previewFrame = page.locator('iframe[title="Preview"]');
  await expect
    .poll(() => previewFrame.getAttribute('src'), { timeout: 30_000 })
    .toContain(`${appUrl.protocol}//preview.${appUrl.host}/`);
  const preview = page.frameLocator('iframe[title="Preview"]');
  await expect(preview.getByRole('heading', { name: "Alice Writer's blog", level: 1 })).toBeVisible(
    { timeout: 30_000 },
  );
  await preview.getByRole('link', { name: 'Hello VibeLog' }).first().click();
  await expect(page.getByLabel('Page')).toHaveValue('/blog/hello-vibelog/');
  await expect(preview.getByRole('heading', { name: 'Hello VibeLog', level: 1 })).toBeVisible();
  await page.getByRole('link', { name: '← Dashboard' }).click();
  await expect(page).toHaveURL(/\/dashboard(?:\?|$)/u);

  // Publish, then read the live blog on its own host.
  await publishFromDashboard(page, 'Publish');
  await expect(publishDestination.getByRole('link')).toHaveAttribute('href', publicSiteUrl);
  const exported = await page.request.get('/api/export');
  expect(exported.status()).toBe(200);
  expect(exported.headers()['content-type']).toContain('application/zip');
  const publicUrl = new URL(publicSiteUrl);
  // A confirmed and published /@name is the writer's own blog, not a preview.
  await page.goto('/@alice-hackmd');
  expect(new URL(page.url()).hostname).toBe(publicUrl.hostname);
  const home = await page.goto(publicUrl.href);
  expect(home?.headers()['content-security-policy']).toContain("default-src 'none'");
  for (const path of ['/rss.xml', '/sitemap-index.xml', '/blog/', '/tags/'])
    expect((await visit(page, new URL(path, publicUrl).href)).status, path).toBe(200);
  await expect(page.getByRole('link', { name: 'Hello VibeLog' }).first()).toBeVisible();
  await page.getByRole('link', { name: 'Hello VibeLog' }).first().click();
  await expect(page).toHaveURL(/\/blog\/hello-vibelog\/$/u);
  await expect(page.locator('.prose')).toContainText('Plain prefix:value');
  await expect(page.locator('.prose p code')).toHaveText('a < b');
  await expect(page.locator('pre code').filter({ hasText: '<div>literal code</div>' })).toHaveText(
    '<div>literal code</div>',
  );
  const highlightedCode = page.locator('pre.vibe-code').filter({
    hasText: 'const greeting = "hello";',
  });
  await expect(highlightedCode).toHaveCount(1);
  await expect
    .poll(
      async () => {
        const tokenColors = await highlightedCode
          .locator('code span')
          .evaluateAll((tokens) => tokens.map((token) => getComputedStyle(token).color));
        return new Set(tokenColors).size;
      },
      { timeout: 30_000 },
    )
    .toBeGreaterThan(1);
  const syntax = await visit(page, `${publicUrl.origin}/assets/syntax.css`);
  expect(syntax.status).toBe(200);
  expect(syntax.headers['content-type']).toContain('text/css');
  const articleJsonLd = await page.locator('script[type="application/ld+json"]').textContent();
  expect(JSON.parse(articleJsonLd ?? '{}')).toMatchObject({
    '@type': 'BlogPosting',
    headline: 'Hello VibeLog',
    author: { name: 'Alice Writer' },
  });
  const markdown = await visit(page, `${publicUrl.origin}/blog/hello-vibelog/index.md`);
  expect(markdown.status).toBe(200);
  expect(markdown.headers['content-type']).toContain('text/markdown');
  expect(markdown.text).toContain('This article came through the complete local publishing path.');
  const llms = await visit(page, `${publicUrl.origin}/llms.txt`);
  expect(llms.status).toBe(200);
  expect(llms.headers['content-type']).toContain('text/plain');
  expect(llms.text).toContain(`${publicUrl.origin}/blog/hello-vibelog/index.md`);
  const robots = await visit(page, `${publicUrl.origin}/robots.txt`);
  expect(robots.status).toBe(200);
  expect(robots.text).toContain(`Sitemap: ${publicUrl.origin}/sitemap-index.xml`);
  const pagefindScript = await visit(page, `${publicUrl.origin}/pagefind/pagefind-component-ui.js`);
  expect(pagefindScript.status).toBe(200);
  expect(pagefindScript.headers['content-type']).toContain('text/javascript');
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalOverflow(page);
  const search = await page.goto(`${publicUrl.origin}/search/`);
  expect(search?.headers()['content-security-policy']).toContain(
    "script-src 'self' 'wasm-unsafe-eval'",
  );
  await expectNoHorizontalOverflow(page);
  const searchInput = page.locator('pagefind-input input');
  await expect(searchInput).toHaveCSS('font-size', '16px');
  await searchInput.fill('complete local publishing path');
  const searchResult = page.locator('pagefind-results a[href="/blog/hello-vibelog/"]');
  await expect(searchResult).toBeVisible({ timeout: 30_000 });
  await searchInput.press('ArrowDown');
  await expect(searchResult).toBeFocused();
  await searchResult.press('Enter');
  await expect(page).toHaveURL(/\/blog\/hello-vibelog\/$/u);
  await page.setViewportSize({ width: 1280, height: 720 });

  await page.goto(`${appUrl.origin}/dashboard`);
  await page.getByRole('button', { name: 'Sign out' }).click();
  const secondMagicLink = await requestMagicLink(
    page,
    request,
    mailpitUrl,
    'second-writer@example.com',
  );
  await page.goto(secondMagicLink);
  // Another writer cannot take a confirmed HackMD account or a used blog address.
  await page.goto('/@alice-hackmd/edit');
  await expect(
    page.getByRole('heading', { name: '@alice-hackmd is already claimed' }),
  ).toBeVisible();
  await page.goto('/@alice-zh-hackmd/edit');
  await page.getByLabel('HackMD API token for @alice-zh-hackmd').fill('token-for-alice-zh-hackmd');
  await page.getByLabel('Blog address').fill('alice');
  await page.getByRole('button', { name: 'Verify and create a draft' }).click();
  await expect(page.getByRole('alert')).toContainText('That blog address is taken.');
  await expect(page).toHaveURL(/\/@alice-zh-hackmd\/edit$/u);
  await claimBlog(page, 'alice-zh-hackmd', 'alice-zh', 'zh-Hant');
  await publishFromDashboard(page, 'Publish');
  const secondPublicUrl = new URL(appUrl.origin);
  secondPublicUrl.hostname = `alice-zh.${secondPublicUrl.hostname}`;
  // Chinese search works on the published blog.
  await page.goto(new URL('/search/', secondPublicUrl).href);
  await page.locator('pagefind-input input').fill('中文搜尋測試');
  await expect(page.locator('pagefind-results a[href="/blog/hello-vibelog/"]')).toBeVisible({
    timeout: 30_000,
  });

  await page.goto(`${appUrl.origin}/dashboard`);
  await openDisclosure(page, 'danger-zone');
  const deleteBlogConfirmation = page.getByLabel(`Type ${secondPublicUrl.hostname} to confirm`);
  await deleteBlogConfirmation.fill(secondPublicUrl.host);
  await page.getByRole('button', { name: 'Delete blog' }).click();
  await expect(page.getByText('Confirmation did not match. Nothing was deleted.')).toBeVisible();
  await openDisclosure(page, 'danger-zone');
  await deleteBlogConfirmation.fill(secondPublicUrl.hostname);
  await page.getByRole('button', { name: 'Delete blog' }).click();
  await expect(page).toHaveURL(/\/onboarding\?deleted=1$/u);
  await expect(page.getByText('Your previous blog was deleted.')).toBeVisible();
  expect((await visit(page, secondPublicUrl.href)).status).toBe(404);

  // Without a blog there is nothing to delete here; the account page has the account's form.
  await expect(page.getByText('Delete', { exact: true })).toHaveCount(0);
  await page.getByRole('link', { name: 'Account' }).click();
  await page.locator('.danger-zone > summary').click();
  await page
    .getByLabel('Type second-writer@example.com to confirm')
    .fill('second-writer@example.com');
  await page.getByRole('button', { name: 'Delete account' }).click();
  await expect(page).toHaveURL(/\/auth\/login\?deleted=1$/u);
  await expect(page.getByText('Your VibeLog account was deleted.')).toBeVisible();
  expect(browserErrors).toEqual([]);
  expect(searchErrors).toEqual([]);
});

test('agent primary entry supports copy, fallback, keyboard and no JavaScript', async ({
  page,
  browser,
}, testInfo) => {
  await page.addInitScript(() => {
    const state = window as typeof window & { agentClipboard?: string; agentCopyFails?: boolean };
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: (text: string) => {
          if (state.agentCopyFails) return Promise.reject(new Error('Clipboard denied'));
          state.agentClipboard = text;
          return Promise.resolve();
        },
      },
    });
  });
  await page.goto('/guide');
  const prompt = page.getByLabel('Agent prompt');
  const button = page.getByRole('button', { name: 'Copy agent prompt' });
  const agentSection = page.getByRole('region', { name: 'Use a coding agent' });
  await expect(prompt).toBeVisible();
  await expect(prompt).toHaveJSProperty('readOnly', true);
  await expect(button).toBeVisible();
  await expect(page.locator('.agent-prompt-primary details')).toHaveCount(0);
  await expect(page.getByText('View prompt')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('agent-entry-desktop.png'), fullPage: true });
  // The prompt sits below the fold in the guide and focus may scroll it, so compare page offsets.
  const pageBox = () =>
    agentSection.evaluate((node) => {
      const box = node.getBoundingClientRect();
      return { x: box.x + scrollX, y: box.y + scrollY, width: box.width, height: box.height };
    });
  const layoutBefore = await pageBox();
  await button.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-agent-copy-status]')).toHaveText(
    'Copied. Paste it into your coding agent.',
  );
  expect(
    await page.evaluate(
      () => (window as typeof window & { agentClipboard?: string }).agentClipboard,
    ),
  ).toBe(await prompt.inputValue());
  // Copy feedback has a reserved row, so nothing below it moves.
  expect(await pageBox()).toEqual(layoutBefore);
  await page.evaluate(() => {
    (window as typeof window & { agentCopyFails?: boolean }).agentCopyFails = true;
  });
  await button.click();
  await expect(prompt).toBeFocused();
  await expect(page.locator('[data-agent-copy-status]')).toHaveText('Select and copy the prompt.');
  expect(await pageBox()).toEqual(layoutBefore);
  expect(
    await prompt.evaluate((node: HTMLTextAreaElement) => node.selectionEnd - node.selectionStart),
  ).toBe((await prompt.inputValue()).length);
  await page.reload();
  await page.getByRole('button', { name: 'No thanks', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalOverflow(page);
  await expect(button).toBeVisible();
  await expect(prompt).toBeVisible();
  await expect(prompt).toHaveCSS('font-size', '16px');
  await page.screenshot({ path: testInfo.outputPath('agent-entry-mobile.png'), fullPage: true });
  await page.setViewportSize({ width: 1280, height: 720 });
  await expectNoHorizontalOverflow(page);
  await page.evaluate(() => {
    document.documentElement.style.zoom = '2';
  });
  await expectNoHorizontalOverflow(page);
  await expect(button).toBeVisible();
  await page.goto('/guide');
  await expect(page.locator('.guide h2')).toHaveText([
    'Publish your first blog',
    'Update or restore your blog',
    'Design and blog features',
    'Use a coding agent',
  ]);
  await page.setViewportSize({ width: 320, height: 820 });
  await expectNoHorizontalOverflow(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('guide-mobile.png'), fullPage: true });
  await page.evaluate(() => {
    document.documentElement.style.zoom = '';
  });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.screenshot({ path: testInfo.outputPath('guide-desktop.png'), fullPage: true });
  await page.evaluate(() => {
    document.documentElement.style.zoom = '2';
  });
  await expectNoHorizontalOverflow(page);
  const noJs = await browser.newContext({
    javaScriptEnabled: false,
    baseURL: process.env.E2E_APP_ORIGIN,
  });
  try {
    const native = await noJs.newPage();
    await native.goto('/');
    await expect(
      native.getByRole('heading', { name: 'Keep writing in HackMD. Publish a real blog.' }),
    ).toBeVisible();
    await native.getByRole('banner').getByRole('link', { name: 'Guide', exact: true }).click();
    const nativePrompt = native.getByLabel('Agent prompt');
    await expect(nativePrompt).toBeVisible();
    await expect(nativePrompt).toContainText(`@vibelog/cli@${CLI_VERSION}`);
    await nativePrompt.click();
    await nativePrompt.press('ControlOrMeta+a');
    expect(
      await nativePrompt.evaluate(
        (node: HTMLTextAreaElement) => node.selectionEnd - node.selectionStart,
      ),
    ).toBe((await nativePrompt.inputValue()).length);
    await native.getByRole('link', { name: 'Sign in' }).click();
    await expect(native.getByLabel('Email')).toBeVisible();
  } finally {
    await noJs.close();
  }
});

interface AgentContext {
  stateVersion: string;
  editorUrl: string;
  design: { revisionId: string; source: string } | null;
}
interface AgentDesign {
  revisionId: string;
  source: string;
  files: Record<string, string>;
}
const THEME = 'styles/theme.css';
/** One CSS rule appended to the theme stylesheet, as a design change. */
function themeChange(design: AgentDesign, rule: string) {
  return [{ type: 'write', path: THEME, content: `${design.files[THEME] ?? ''}\n${rule}\n` }];
}

test('agent draft access supports human publish and explicit publishing upgrade', async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(240_000);
  const origin = process.env.E2E_APP_ORIGIN;
  const mailpitUrl = process.env.E2E_MAILPIT_URL;
  if (!origin || !mailpitUrl) throw new Error('E2E origins are required');
  const api = '/api/agent/v2';
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const started = await runCliProcess(['login', '--no-wait', '--draft-only', '--origin', origin]);
  expect(started.exitCode).toBe(0);
  const approval = started.output[0] as {
    status: string;
    authorizationUrl: string;
    userCode: string;
  };
  expect(approval.status).toBe('approval_required');
  const pairing = approval;
  await page.goto(pairing.authorizationUrl);
  await expect(page).toHaveURL(/\/auth\/login\?returnTo=/u);
  await expect(
    page.getByText('Sign in first, then approve your agent’s access to your private draft.'),
  ).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('agent-login-mobile.png'), fullPage: true });
  const returnTo = `/agent/authorize?code=${pairing.userCode}`;
  const email = `agent-${String(Date.now())}@example.com`;
  const wrongEmail = `other-${email}`;
  const link = await requestMagicLink(page, request, mailpitUrl, wrongEmail, returnTo);
  await expect(
    page.getByText(
      'Open the link to sign in, then approve your agent’s draft access. You can close this tab.',
    ),
  ).toBeVisible();
  await page.goto(link);
  await expect(page.getByRole('heading', { name: 'Authorize your agent' })).toBeVisible();
  await expect(page.getByText(wrongEmail, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Use a different account' }).click();
  await expect(page).toHaveURL(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
  const intendedLink = await requestMagicLink(page, request, mailpitUrl, email, returnTo);
  await page.goto(intendedLink);
  await expect(page.getByText(email, { exact: true })).toBeVisible();
  await page.goto(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
  await expect(page).toHaveURL(returnTo);
  await expect(page.getByText(pairing.userCode, { exact: true })).toBeVisible();
  await page.goto(`${returnTo}&done=1`);
  await expect(page.getByRole('heading', { name: 'Authorize your agent' })).toBeVisible();
  const form = page.locator('form[action="/agent/authorize"]');
  const csrf = await form.locator('input[name="csrfToken"]').inputValue();
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalOverflow(page);
  await page.getByRole('button', { name: 'Authorize draft access' }).focus();
  await expect(page.getByRole('button', { name: 'Authorize draft access' })).toBeFocused();
  await page.screenshot({
    path: testInfo.outputPath('agent-authorization-mobile.png'),
    fullPage: true,
  });
  await page.setViewportSize({ width: 1280, height: 720 });
  expect(
    (
      await page.request.post('/agent/authorize', {
        headers: { origin },
        form: { code: pairing.userCode, decision: 'approve', csrfToken: 'invalid' },
        maxRedirects: 0,
      })
    ).status(),
  ).toBe(403);
  expect(
    (
      await page.request.post('/auth/logout', {
        headers: { origin },
        form: { csrfToken: 'invalid', returnTo },
        maxRedirects: 0,
      })
    ).status(),
  ).toBe(403);
  // A draft-only request cannot be widened by editing the approval form.
  await form.evaluate((node) => {
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = 'canPublish';
    input.value = 'true';
    node.append(input);
  });
  await page.getByRole('button', { name: 'Authorize draft access' }).click();
  await expect(page).toHaveURL(returnTo);
  await expect(page.getByRole('heading', { name: 'Draft access approved' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Draft access approved' })).toBeVisible();
  // Browser approval can finish before the CLI's persisted first-poll deadline.
  await new Promise((resolve) =>
    setTimeout(resolve, Math.max(0, (started.state.pairing?.nextPollAt ?? 0) - Date.now())),
  );
  const resumed = await runCliProcess(
    ['login', '--no-wait', '--draft-only', '--origin', origin],
    started.state,
  );
  expect(resumed.exitCode).toBe(0);
  expect(resumed.output).toEqual([expect.objectContaining({ status: 'authorized' })]);
  expect(resumed.state.pairing).toBeNull();
  const credentials = resumed.state.credentials;
  if (!credentials) throw new Error('Missing test authorization');
  expect(JSON.stringify([...started.output, ...resumed.output])).not.toContain(credentials.token);
  const privateDeviceCode = started.state.pairing?.deviceCode;
  if (!privateDeviceCode) throw new Error('Missing test pairing');
  expect(JSON.stringify([...started.output, ...resumed.output])).not.toContain(privateDeviceCode);
  const headers = { authorization: `Bearer ${credentials.token}` };
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Agent connected' })).toBeVisible();
  const unrelatedPairing = await request.post(`${api}/pairings`, { data: {} });
  const denied = (await unrelatedPairing.json()) as { authorizationUrl: string; userCode: string };
  await page.goto(denied.authorizationUrl);
  await page.getByRole('button', { name: 'Deny', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Access denied' })).toBeVisible();
  expect(
    (
      await request.post(`${api}/pairings/token`, { data: { deviceCode: privateDeviceCode } })
    ).status(),
  ).toBe(403);
  // A browser session is not an agent grant, and the retired v1 API answers nothing else.
  expect((await page.request.get(`${api}/context`)).status()).toBe(401);
  expect((await request.get('/api/agent/v1/context', { headers })).status()).toBe(410);
  expect(
    (await request.post('/actions/publish', { headers, data: {}, maxRedirects: 0 })).status(),
  ).toBe(302);
  expect(await (await request.get(`${api}/context`, { headers })).json()).toMatchObject({
    blog: null,
    sourceReady: false,
    draftReady: false,
    nextActions: [{ action: 'connect' }],
  });
  const session = (await (await request.get(`${api}/session`, { headers })).json()) as {
    permission: string;
    expiresAt: string;
  };
  expect(session).toHaveProperty('canPublish', false);
  expect(session.permission).toBe('draft:read-write');
  expect(Date.parse(session.expiresAt)).toBeGreaterThan(Date.now());
  const username = `agent-${String(Date.now())}`;
  const hackmd = `${username}-hackmd`;
  const connect = { username, hackmdUsername: hackmd, language: 'en' };
  // Agents cannot create a blog: the writer confirms the HackMD account in the browser first.
  const unclaimed = await request.post(`${api}/connect`, {
    headers: { ...headers, 'Idempotency-Key': `connect-unclaimed-${String(Date.now())}` },
    data: connect,
  });
  expect(unclaimed.status()).toBe(409);
  const claimRequired = (await unclaimed.json()) as { error: { code: string; message: string } };
  expect(claimRequired.error.code).toBe('claim_required');
  expect(claimRequired.error.message).toContain(`${origin}/@${hackmd}/edit`);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/@${hackmd}/edit`);
  await expectNoHorizontalOverflow(page);
  await page.setViewportSize({ width: 1280, height: 720 });
  await claimBlog(page, hackmd, username);
  await expect
    .poll(
      async () =>
        (
          (await (await request.get(`${api}/context`, { headers })).json()) as {
            draftReady: boolean;
          }
        ).draftReady,
      { timeout: 90_000, intervals: [2000] },
    )
    .toBe(true);
  const key = `connect-${String(Date.now())}-request`;
  const unchangedConnect = await request.post(`${api}/connect`, {
    headers: { ...headers, 'Idempotency-Key': key },
    data: connect,
  });
  expect(await unchangedConnect.json()).toEqual({ status: 'unchanged' });
  const replay = await request.post(`${api}/connect`, {
    headers: { ...headers, 'Idempotency-Key': key },
    data: connect,
  });
  expect(await replay.json()).toEqual({ status: 'unchanged' });
  // The confirmed HackMD account cannot be swapped by an agent.
  const swapped = await request.post(`${api}/connect`, {
    headers: { ...headers, 'Idempotency-Key': `connect-swap-${String(Date.now())}` },
    data: { ...connect, hackmdUsername: 'alice-hackmd' },
  });
  expect(swapped.status()).toBe(409);
  const context = (await (await request.get(`${api}/context`, { headers })).json()) as AgentContext;
  expect(context).toMatchObject({
    publication: { status: 'not_published', publicUrl: null },
    postCounts: { total: 2, selected: 2 },
    sourceReady: true,
    draftReady: true,
    operationId: null,
    design: { source: 'system' },
    nextActions: ['design', 'identity', 'selection', 'sync', 'open_editor'].map((action) => ({
      action,
    })),
  });
  expect(context.editorUrl).toBe(`${origin}/dashboard`);
  expect(JSON.stringify(context)).not.toContain('This article came through');

  // The design is a set of files, changed against the revision the agent read.
  const guide = (await (await request.get(`${api}/design/guide`, { headers })).json()) as {
    contentSecurityPolicy: string;
  };
  expect(guide.contentSecurityPolicy).toContain("default-src 'none'");
  const design = (await (await request.get(`${api}/design`, { headers })).json()) as AgentDesign;
  expect(design.revisionId).toBe(context.design?.revisionId);
  expect(Object.keys(design.files)).toEqual(expect.arrayContaining([THEME, 'layout.liquid']));
  const firstChange = themeChange(design, 'body { font-family: ui-monospace, monospace; }');
  const invalid = await request.post(`${api}/design/validate`, {
    headers,
    data: {
      baseRevisionId: design.revisionId,
      changes: [{ type: 'write', path: 'layout.liquid', content: '{% if %}' }],
    },
  });
  expect(await invalid.json()).toMatchObject({ valid: false });
  const validated = await request.post(`${api}/design/validate`, {
    headers,
    data: { baseRevisionId: design.revisionId, changes: firstChange },
  });
  expect(validated.status()).toBe(200);
  expect(await validated.json()).toMatchObject({ valid: true });
  const saved = await request.post(`${api}/design`, {
    headers: { ...headers, 'Idempotency-Key': `design-${String(Date.now())}-request` },
    data: {
      stateVersion: context.stateVersion,
      baseRevisionId: design.revisionId,
      changes: firstChange,
    },
  });
  expect(saved.status()).toBe(200);
  const firstRevision = (await saved.json()) as { status: string; revisionId: string };
  expect(firstRevision.status).toBe('saved');
  expect((await request.post(`${api}/publish`, { headers, data: {} })).status()).toBe(403);
  const publicUrl = new URL(origin);
  publicUrl.hostname = `${username}.${publicUrl.hostname}`;
  expect((await visit(page, publicUrl.href)).status).toBe(404);

  // The writer sees the agent's design and publishes it from the dashboard.
  await page.goto(context.editorUrl);
  await expect(page.getByText('Design from your coding agent', { exact: true })).toBeVisible();
  await expect(page.locator('details[data-agent-prompt]')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('agent-editor-desktop.png'), fullPage: true });
  await openDisclosure(page, 'agent');
  await expect(page.getByLabel('Agent prompt')).toContainText(`@vibelog/cli@${CLI_VERSION}`);
  await publishFromDashboard(page, 'Publish');
  // Open sections stay open across the dashboard's in-place refresh.
  await expect(page.locator('details[data-disclosure-key="agent"]')).toHaveAttribute('open', '');
  await page.getByRole('button', { name: 'Copy agent prompt' }).click();
  await expect(page.locator('[data-agent-copy-status]')).toHaveText(/Copied\.|Select and copy/u);
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('agent-editor-mobile.png'), fullPage: true });
  await page.setViewportSize({ width: 1280, height: 720 });
  const liveStyle = await themeStylesheet(page, publicUrl.href);
  expect(liveStyle).toBeTruthy();

  // A later design change stays in the draft until it is published.
  const current = (await (await request.get(`${api}/context`, { headers })).json()) as AgentContext;
  const latest = (await (await request.get(`${api}/design`, { headers })).json()) as AgentDesign;
  expect(latest.revisionId).toBe(firstRevision.revisionId);
  const update = await request.post(`${api}/design`, {
    headers: { ...headers, 'Idempotency-Key': `existing-design-${String(Date.now())}` },
    data: {
      stateVersion: current.stateVersion,
      baseRevisionId: latest.revisionId,
      changes: [
        {
          type: 'replace',
          path: THEME,
          oldText: 'body { font-family: ui-monospace, monospace; }',
          newText: 'body { font-family: ui-monospace, monospace; color: #991b1b; }',
        },
      ],
    },
  });
  expect(update.status()).toBe(200);
  expect(await themeStylesheet(page, publicUrl.href)).toBe(liveStyle);
  // A change against a revision that is no longer the draft is refused.
  const stale = await request.post(`${api}/design`, {
    headers: { ...headers, 'Idempotency-Key': `stale-design-${String(Date.now())}` },
    data: {
      stateVersion: current.stateVersion,
      baseRevisionId: design.revisionId,
      changes: firstChange,
    },
  });
  expect(stale.status()).toBe(409);
  expect(await stale.json()).toHaveProperty('error.code', 'state_changed');
  const beforePublish: unknown = await (await request.get(`${api}/context`, { headers })).json();
  expect(beforePublish).toMatchObject({
    canPublish: false,
    postCounts: { total: 2, selected: 2 },
    publication: { status: 'changes_pending', publicUrl: publicUrl.href },
  });
  const upgrade = await runCliProcess(
    ['login', '--no-wait', '--allow-publish', '--origin', origin],
    resumed.state,
  );
  expect(upgrade.exitCode).toBe(0);
  expect(upgrade.state.credentials).toEqual(resumed.state.credentials);
  const publishApproval = upgrade.output[0] as { authorizationUrl: string; canPublish: boolean };
  expect(publishApproval.canPublish).toBe(true);
  await page.goto(publishApproval.authorizationUrl);
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalOverflow(page);
  const approvePublish = page.getByRole('button', {
    name: 'Authorize draft and publishing access',
    exact: true,
  });
  await approvePublish.focus();
  await expect(approvePublish).toBeFocused();
  await page.screenshot({
    path: testInfo.outputPath('agent-publish-consent-mobile.png'),
    fullPage: true,
  });
  await page.setViewportSize({ width: 1280, height: 720 });
  await approvePublish.click();
  await expect(
    page.getByRole('heading', { name: 'Draft and publishing access approved' }),
  ).toBeVisible();
  await new Promise((resolve) =>
    setTimeout(resolve, Math.max(0, (upgrade.state.pairing?.nextPollAt ?? 0) - Date.now())),
  );
  const publisher = await runCliProcess(
    ['login', '--no-wait', '--allow-publish', '--origin', origin],
    upgrade.state,
  );
  expect(publisher.exitCode).toBe(0);
  expect(publisher.output[0]).toMatchObject({ status: 'authorized', canPublish: true });
  const publishCredentials = publisher.state.credentials;
  if (!publishCredentials) throw new Error('Missing publish authorization');
  expect((await request.get(`${api}/context`, { headers })).status()).toBe(401);
  headers.authorization = `Bearer ${publishCredentials.token}`;
  const fresh = (await (await request.get(`${api}/context`, { headers })).json()) as AgentContext;
  const publishKey = `agent-publish-${String(Date.now())}`;
  const publishBody = { stateVersion: fresh.stateVersion };
  const published = await request.post(`${api}/publish`, {
    headers: { ...headers, 'Idempotency-Key': publishKey },
    data: publishBody,
  });
  expect(published.status()).toBe(202);
  const publishing = (await published.json()) as { operationId: string };
  expect(
    await (
      await request.post(`${api}/publish`, {
        headers: { ...headers, 'Idempotency-Key': publishKey },
        data: publishBody,
      })
    ).json(),
  ).toEqual(publishing);
  await expect
    .poll(
      async () =>
        (
          (await (
            await request.get(`${api}/operations/${publishing.operationId}`, { headers })
          ).json()) as { status: string }
        ).status,
      { timeout: 60_000, intervals: [1000] },
    )
    .toBe('succeeded');
  expect(await (await request.get(`${api}/context`, { headers })).json()).toHaveProperty(
    'publication',
    { status: 'current', publicUrl: publicUrl.href },
  );
  for (const path of ['/', '/blog/hello-vibelog/', '/search/', '/rss.xml', '/llms.txt'])
    expect((await visit(page, new URL(path, publicUrl).href)).status, path).toBe(200);
  expect(await themeStylesheet(page, publicUrl.href)).not.toBe(liveStyle);
  expect(
    await (
      await request.post(`${api}/publish`, {
        headers: { ...headers, 'Idempotency-Key': `publish-noop-${String(Date.now())}` },
        data: publishBody,
      })
    ).json(),
  ).toEqual({ status: 'unchanged' });
  await page.goto('/account/agents');
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalOverflow(page);
  // Agent access is the prompt's own page, so it shows without a disclosure.
  await expect(page.locator('summary').filter({ hasText: 'Continue with your agent' })).toHaveCount(
    0,
  );
  await expect(page.getByLabel('Agent prompt')).toBeVisible();
  await expect(page.getByLabel('Agent prompt')).toContainText(
    'Reuse my existing blog and saved design',
  );
  await page.getByRole('button', { name: 'Copy agent prompt' }).click();
  await expect(page.locator('[data-agent-copy-status]')).toHaveText(/Copied\.|Select and copy/u);
  await expectNoHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('agent-access-mobile.png'), fullPage: true });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/account/agents');
  await page.getByRole('button', { name: 'Revoke access' }).click();
  await expect(page.getByRole('button', { name: 'Revoke access' })).toHaveCount(0);
  expect((await request.get(`${api}/context`, { headers })).status()).toBe(401);
  await page.goto('/dashboard');
  await openDisclosure(page, 'danger-zone');
  await page.getByLabel(`Type ${email} to confirm`).fill(email);
  await page.getByRole('button', { name: 'Delete account' }).click();
  await expect(page).toHaveURL(/\/auth\/login\?deleted=1$/u);
  expect((await visit(page, publicUrl.href)).status).toBe(404);
  // Return-to values outside the whitelist cannot redirect sign-out to another site.
  const cleanupLink = await requestMagicLink(page, request, mailpitUrl, `cleanup-${email}`);
  await page.goto(cleanupLink);
  await page.goto(pairing.authorizationUrl);
  await expect(page.getByRole('heading', { name: 'Request unavailable' })).toBeVisible();
  await expect(page.getByText(pairing.userCode, { exact: true })).toHaveCount(0);
  const logoutToken = await page
    .locator('form[action="/auth/logout"] input[name="csrfToken"]')
    .inputValue();
  const logout = await page.request.post('/auth/logout', {
    headers: { origin },
    form: { csrfToken: logoutToken, returnTo: 'https://example.com' },
    maxRedirects: 0,
  });
  expect(logout.status()).toBe(303);
  expect(logout.headers().location).toBe('/auth/login');
  expect(csrf).toBeTruthy();
  expect(errors).toEqual([]);
});

test('browser-approved agent publishes its first release through the CLI', async ({
  page,
  request,
}) => {
  test.setTimeout(180_000);
  const origin = process.env.E2E_APP_ORIGIN;
  const mailpit = process.env.E2E_MAILPIT_URL;
  if (!origin || !mailpit) throw new Error('Missing E2E origins');
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const started = await runCliProcess(['login', '--no-wait', '--origin', origin]);
  expect(started.exitCode).toBe(0);
  const approval = started.output[0] as { authorizationUrl: string; userCode: string };
  const email = `publisher-${String(Date.now())}@example.com`;
  const link = await requestMagicLink(
    page,
    request,
    mailpit,
    email,
    `/agent/authorize?code=${approval.userCode}`,
  );
  await page.goto(link);
  await page
    .getByRole('button', { name: 'Authorize draft and publishing access', exact: true })
    .click();
  await new Promise((resolve) =>
    setTimeout(resolve, Math.max(0, (started.state.pairing?.nextPollAt ?? 0) - Date.now())),
  );
  const authorized = await runCliProcess(['login', '--no-wait', '--origin', origin], started.state);
  expect(authorized.exitCode).toBe(0);
  expect(authorized.output[0]).toMatchObject({ status: 'authorized', canPublish: true });
  const cli = (args: string[], input?: unknown) =>
    runCliProcess(
      [...args, '--origin', origin],
      authorized.state,
      input === undefined ? undefined : JSON.stringify(input),
    );
  const username = `publisher-${String(Date.now())}`;
  const hackmd = `${username}-hackmd`;
  const connectBody = { username, hackmdUsername: hackmd, language: 'en' };
  // The CLI cannot create a blog; it points the writer to the browser claim instead.
  const unclaimed = await cli(
    ['connect', '--file', '-', '--request-key', `connect-${String(Date.now())}`],
    connectBody,
  );
  expect(unclaimed.exitCode).not.toBe(0);
  expect(JSON.stringify(unclaimed.output)).toContain('claim_required');
  await claimBlog(page, hackmd, username);
  await expect
    .poll(async () => ((await cli(['context'])).output[0] as { draftReady?: boolean }).draftReady, {
      timeout: 90_000,
      intervals: [2000],
    })
    .toBe(true);
  const connected = await cli(
    ['connect', '--file', '-', '--request-key', `connect-${String(Date.now())}-ready`],
    connectBody,
  );
  expect(connected.output[0]).toMatchObject({ status: 'unchanged' });
  const before = (await cli(['context'])).output[0] as AgentContext;
  await page.goto(before.editorUrl);
  await expect(page.locator('[data-editor-root]')).toBeVisible();
  const reused = await cli(['login', '--no-wait']);
  expect(reused.output[0]).toMatchObject({ status: 'authorized', canPublish: true });
  expect(reused.state.pairing).toBeNull();
  expect(reused.state.credentials).toEqual(authorized.state.credentials);
  expect(before).toMatchObject({
    publication: { status: 'not_published', publicUrl: null },
    postCounts: { total: 2, selected: 2 },
  });
  const publicUrl = new URL(origin);
  publicUrl.hostname = `${username}.${publicUrl.hostname}`;
  expect((await visit(page, publicUrl.href)).status).toBe(404);
  expect((await cli(['guide'])).output[0]).toHaveProperty('contentSecurityPolicy');
  const design = (await cli(['design'])).output[0] as AgentDesign;
  const changes = themeChange(design, '.site-header { border-block-end: 2px solid; }');
  expect(
    (await cli(['validate', '--file', '-'], { baseRevisionId: design.revisionId, changes }))
      .output[0],
  ).toMatchObject({ valid: true });
  const submitted = await cli(
    ['design', '--file', '-', '--request-key', `design-${String(Date.now())}`],
    { stateVersion: before.stateVersion, baseRevisionId: design.revisionId, changes },
  );
  expect(submitted.exitCode).toBe(0);
  expect(submitted.output[0]).toMatchObject({ status: 'saved' });
  const draft = (await cli(['context'])).output[0] as AgentContext;
  expect(draft).toMatchObject({
    design: { source: 'agent' },
    publication: { status: 'not_published', publicUrl: null },
  });
  const published = await cli(
    ['publish', '--file', '-', '--request-key', `publish-${String(Date.now())}`],
    { stateVersion: draft.stateVersion },
  );
  expect(published.exitCode).toBe(0);
  const release = published.output[0] as { operationId: string };
  expect((await cli(['wait', release.operationId])).output[0]).toMatchObject({
    status: 'succeeded',
  });
  expect((await cli(['context'])).output[0]).toMatchObject({
    publication: { status: 'current', publicUrl: publicUrl.href },
  });
  for (const path of ['/', '/blog/hello-vibelog/', '/search/', '/rss.xml', '/llms.txt'])
    expect((await visit(page, new URL(path, publicUrl).href)).status, path).toBe(200);
  const style = await themeStylesheet(page, publicUrl.href);
  // Published stylesheets are minified.
  expect((await visit(page, new URL(style ?? '/', publicUrl).href)).text).toContain(
    '.site-header{border-block-end:2px solid}',
  );
  expect(
    JSON.stringify([
      started.output,
      authorized.output,
      connected.output,
      submitted.output,
      published.output,
    ]),
  ).not.toContain(authorized.state.credentials?.token);
  await page.goto('/dashboard');
  await openDisclosure(page, 'danger-zone');
  await page.getByLabel(`Type ${email} to confirm`).fill(email);
  await page.getByRole('button', { name: 'Delete account' }).click();
  await expect(page).toHaveURL(/\/auth\/login\?deleted=1$/u);
  expect(errors).toEqual([]);
});

test('an anonymous visitor swaps hackmd.io for the app origin and sees the blog', async ({
  browser,
  page,
  request,
}) => {
  test.setTimeout(240_000);
  const browserErrors: string[] = [];
  page.on('pageerror', (error) => browserErrors.push(error.message));
  // Nobody has claimed @preview-hackmd yet: its /@name builds the anonymous preview.
  const first = await page.goto('/@preview-hackmd');
  expect(first?.headers()['x-robots-tag']).toBe('noindex, nofollow');
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', 'noindex, nofollow');
  // The page refreshes itself until the shared preview build is ready.
  const frame = page.locator('iframe.profile-preview-frame');
  await expect(frame).toBeVisible({ timeout: 200_000 });
  const src = await frame.getAttribute('src');
  expect(src).toMatch(/^http:\/\/try-[0-9a-f]{12}\./u);
  await expect(page.getByRole('link', { name: 'Claim this blog' })).toBeVisible();
  await expect(page.locator('.profile-preview-bar')).toContainText(
    'Preview of @preview-hackmd’s public HackMD notes, not published yet.',
  );
  await page.setViewportSize({ width: 320, height: 820 });
  await expectNoHorizontalOverflow(page);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.evaluate(() => {
    document.documentElement.style.zoom = '2';
  });
  await expectNoHorizontalOverflow(page);
  await page.evaluate(() => {
    document.documentElement.style.zoom = '';
  });
  await expect(
    page.frameLocator('iframe.profile-preview-frame').getByRole('link').first(),
  ).toBeVisible();
  expect(browserErrors).toEqual([]);
  // The browser resolves the preview host to this machine; open it directly.
  const site = await page.goto(src ?? '');
  expect(site?.ok()).toBe(true);
  expect(site?.headers()['x-robots-tag']).toBe('noindex, nofollow');
  expect(site?.headers()['content-security-policy']).toContain('frame-ancestors');

  // A visitor who signs in through the claim link is asked to prove the HackMD account.
  const mailpitUrl = process.env.E2E_MAILPIT_URL;
  if (!mailpitUrl) throw new Error('E2E_MAILPIT_URL is required');
  await page.route('https://www.googletagmanager.com/gtag/js**', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: '' }),
  );
  await page.goto('/@preview-hackmd');
  await page
    .getByRole('region', { name: 'Allow Google Analytics?' })
    .getByRole('button', { name: 'Allow', exact: true })
    .click();
  // GA sees the funnel step and the page type, never the HackMD name.
  const gaCommands = () =>
    page.evaluate(() =>
      ((window as typeof window & { dataLayer?: IArguments[] }).dataLayer ?? []).map((entry) =>
        JSON.stringify(Array.from(entry)),
      ),
    );
  await expect.poll(gaCommands).toContainEqual('["event","preview_ready"]');
  expect((await gaCommands()).join()).toContain('/@name');
  expect((await gaCommands()).join()).toContain('"page_title":"@name on VibeLog');
  expect((await gaCommands()).join()).not.toContain('preview-hackmd');
  const claim = page.getByRole('link', { name: 'Claim this blog' });
  await claim.evaluate((link) => {
    link.addEventListener(
      'click',
      (event) => {
        event.preventDefault();
      },
      { once: true },
    );
  });
  await claim.click();
  await expect.poll(gaCommands).toContainEqual('["event","claim_start"]');
  await claim.click();
  await expect(page).toHaveURL(/\/auth\/login\?returnTo=%2F%40preview-hackmd%2Fedit$/u);
  const magicLink = await requestMagicLink(
    page,
    request,
    mailpitUrl,
    'claimer@example.com',
    '/@preview-hackmd/edit',
  );
  await page.goto(magicLink);
  await expect(page).toHaveURL(/\/@preview-hackmd\/edit$/u);
  await expect(page.getByLabel('HackMD API token for @preview-hackmd')).toBeVisible();

  const noJs = await browser.newContext({
    javaScriptEnabled: false,
    baseURL: process.env.E2E_APP_ORIGIN,
    storageState: await page.context().storageState(),
    viewport: { width: 320, height: 820 },
  });
  try {
    const native = await noJs.newPage();
    await native.goto('/@preview-hackmd/edit');
    await expectNoHorizontalOverflow(native);
    await expect(native.locator('[data-blog-hostname]')).toHaveText(
      `preview-hackmd.${new URL(native.url()).host}`,
    );
    const token = native.getByLabel('HackMD API token for @preview-hackmd');
    await expect(token).toHaveAccessibleDescription(/Delete it in HackMD after verification/u);
    await token.focus();
    await native.keyboard.press('Tab');
    await expect(native.getByRole('link', { name: 'HackMD API settings' })).toBeFocused();
    await token.fill('token-for-preview-hackmd');
    await native.getByRole('button', { name: 'Verify and create a draft' }).click();
    await expect(native).toHaveURL(/\/operations\/[\da-f-]+$/u);
    await expect
      .poll(
        async () => {
          await native.reload();
          return native.locator('[data-operation-feedback]').getAttribute('data-state');
        },
        { timeout: 120_000 },
      )
      .toBe('succeeded');
    await expect(native.getByRole('heading', { name: 'Your blog is ready' })).toBeVisible();
    await native.getByRole('link', { name: 'See your blog' }).click();
    await expect(native).toHaveURL(/\/dashboard(?:\?|$)/u);
  } finally {
    await noJs.close();
  }
});

test('the dashboard brings in notes written in HackMD without "Sync now"', async ({
  page,
  request,
}) => {
  test.setTimeout(180_000);
  const mailpitUrl = process.env.E2E_MAILPIT_URL ?? 'http://127.0.0.1:8025';
  const link = await requestMagicLink(page, request, mailpitUrl, 'later@example.com');
  await page.goto(link);
  await claimBlog(page, 'later-hackmd', 'later');
  const content = page.locator('#content');
  await expect(content.getByText('3 of 3 included')).toBeVisible({ timeout: 60_000 });
  await expect(content.locator('.article-titles')).toContainText('Written Later');
  await expect(page.getByRole('button', { name: 'Publish', exact: true })).toBeEnabled();

  // Coming back to the tab asks again, and says nothing when there is nothing new.
  await publishFromDashboard(page, 'Publish');
  const comeBack = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  const looked = page.waitForResponse('**/actions/blog/check');
  await comeBack();
  expect((await looked).ok()).toBe(true);
  await expect(content.getByText(/synced|up to date/u)).toBeVisible();
  await expect(page.locator('[data-publication-state]')).toHaveAttribute(
    'data-publication-state',
    'live',
  );

  // What is typed while the new page is on its way stays: the page is not replaced under it.
  const title = page.getByLabel('Blog title');
  await page.locator('details', { has: title }).evaluateAll((all) => {
    for (const item of all) item.setAttribute('open', '');
  });
  await page.route('**/actions/blog/check', (route) =>
    route.fulfill({ status: 202, json: { pollUrl: '/e2e-finished-sync' } }),
  );
  await page.route('**/e2e-finished-sync', (route) =>
    route.fulfill({ json: { status: 'succeeded' } }),
  );
  await page.route('**/dashboard', async (route) => {
    await title.fill('Typed meanwhile');
    await route.continue();
  });
  await comeBack();
  await expect(content.getByText('Reload this page when you finish your edits')).toBeVisible();
  await expect(title).toHaveValue('Typed meanwhile');
  await expect(page.getByRole('button', { name: 'Sync now' })).toBeEnabled();
});
