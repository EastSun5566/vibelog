import { expect, test, type APIRequestContext, type Frame, type Page } from '@playwright/test';

// The main writer flow, end to end through the web and worker processes: a writer imports
// their HackMD notes, designs the blog in the Studio, previews it, publishes it, publishes a
// change and restores the first release. No AI provider is involved.
test.describe.configure({ retries: 0 });

const FIRST = 'rgb(250, 240, 200)';
const SECOND = 'rgb(200, 230, 250)';

async function signIn(page: Page, request: APIRequestContext, mailpitUrl: string, email: string) {
  await page.goto('/auth/login');
  await page.getByLabel('Email').fill(email);
  await page.getByRole('button', { name: 'Email me a sign-in link' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  let link: string | undefined;
  await expect
    .poll(async () => {
      const list = await request.get(`${mailpitUrl}/api/v1/messages?start=0&limit=10`);
      if (!list.ok()) return undefined;
      const body = (await list.json()) as {
        messages?: { ID?: string; To?: { Address?: string }[] }[];
      };
      // Other tests share the mailbox: take the newest message to this address.
      for (const summary of body.messages ?? []) {
        if (!summary.To?.some((to) => to.Address === email)) continue;
        const id = summary.ID ?? '';
        const message = (await (
          await request.get(`${mailpitUrl}/api/v1/message/${encodeURIComponent(id)}`)
        ).json()) as { Text?: string; text?: string };
        const text = message.Text ?? message.text ?? '';
        link = /https?:\/\/[^\s<"]+\/api\/auth\/magic-link\/verify[^\s<"]*/u.exec(text)?.[0];
        if (link) return link;
      }
      return undefined;
    })
    .toBeTruthy();
  await page.goto(link ?? '');
}

function previewFrame(page: Page): Frame | undefined {
  return page.frames().find((frame) => frame !== page.mainFrame() && frame.url() !== 'about:blank');
}

async function previewBackground(page: Page): Promise<string | undefined> {
  const frame = previewFrame(page);
  if (!frame) return undefined;
  try {
    return await frame.evaluate(() => getComputedStyle(document.body).backgroundColor);
  } catch {
    return undefined; // The frame is navigating to the new render.
  }
}

/** Opens the Studio from the dashboard and sets the page background in the theme stylesheet. */
async function designBackground(page: Page, color: string): Promise<void> {
  await page.getByRole('link', { name: 'Open Studio' }).click();
  await expect(page).toHaveURL(/\/studio\/?$/u);
  await expect(page.locator('.studio-status')).toHaveText('Saved', { timeout: 60_000 });
  await expect.poll(() => previewBackground(page), { timeout: 30_000 }).toBeTruthy();

  await page.getByRole('tab', { name: 'Advanced' }).click();
  await page.getByLabel('File').selectOption('styles/theme.css');
  await page.locator('.studio-editor .cm-content').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.insertText(`\nbody { background: ${color}; }\n`);
  // The preview session renders the unsaved buffer: the design is visible before it is saved.
  await expect.poll(() => previewBackground(page), { timeout: 30_000 }).toBe(color);

  await expect(page.locator('.studio-status')).toHaveText('Unsaved changes');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('.studio-status')).toHaveText('Saved', { timeout: 30_000 });
  await page.getByRole('link', { name: '← Dashboard' }).click();
  await expect(page).toHaveURL(/\/dashboard(?:\?|$)/u);
  await expect(page.getByText('Your design', { exact: true })).toBeVisible();
}

/** Publishes from the Studio: what becomes public, then the live site. */
async function publishFromStudio(page: Page): Promise<void> {
  // The dashboard's picture shows the draft, and leads to the Studio.
  const picture = page.locator('.design-preview');
  await expect(
    picture.frameLocator('iframe').getByRole('link', { name: 'Hello VibeLog' }),
  ).toBeVisible();
  const box = await picture.boundingBox();
  if (!box) throw new Error('no picture of the draft');
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page).toHaveURL(/\/studio\/?$/u);
  await expect(page.locator('.studio-status')).toHaveText('Saved', { timeout: 60_000 });
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('gets this design. Your articles stay the same.');
  await dialog.getByRole('button', { name: 'Publish now' }).click();
  await expect(dialog.getByRole('heading', { name: 'Your blog is live' })).toBeVisible({
    timeout: 120_000,
  });
  await dialog.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('link', { name: '← Dashboard' }).click();
  await expect(page.locator('[data-publication-state]')).toHaveAttribute(
    'data-publication-state',
    'live',
  );
}

async function publish(page: Page, label: string): Promise<void> {
  const button = page.getByRole('button', { name: label });
  await expect(button).toBeEnabled({ timeout: 60_000 });
  await button.click();
  await expect(page.locator('[data-publication-state]')).toHaveAttribute(
    'data-publication-state',
    'live',
    {
      timeout: 120_000,
    },
  );
}

/** The page background of the live public home page, read in a separate tab. */
async function publicBackground(page: Page, home: string): Promise<string> {
  const tab = await page.context().newPage();
  try {
    // A query string keeps the browser cache out of it; theme stylesheets are content-hashed.
    await tab.goto(`${home}?visit=${String(Date.now())}`);
    return await tab.evaluate(() => getComputedStyle(document.body).backgroundColor);
  } finally {
    await tab.close();
  }
}

test('imports, designs, previews, publishes and restores a blog', async ({ page, request }) => {
  const mailpitUrl = process.env.E2E_MAILPIT_URL;
  const origin = process.env.E2E_APP_ORIGIN;
  if (!mailpitUrl || !origin) throw new Error('E2E_MAILPIT_URL and E2E_APP_ORIGIN are required');
  const handle = `v3writer${String(Date.now() % 100_000)}`;

  await signIn(page, request, mailpitUrl, `${handle}@example.com`);

  // Import: claim the HackMD profile; the first sync imports both fixture notes.
  await page.goto(`/@${handle}/edit`);
  await page.getByLabel(`HackMD API token for @${handle}`).fill(`token-for-${handle}`);
  await page.getByLabel('Blog address').fill(handle);
  await page.getByLabel('Blog language').selectOption('en');
  await page.getByRole('button', { name: 'Verify and create a draft' }).click();
  await expect(page).toHaveURL(/\/dashboard(?:\?|$)/u, { timeout: 120_000 });
  await expect(page.getByRole('button', { name: 'Publish' })).toBeEnabled({
    timeout: 120_000,
  });
  await expect(page.getByText('Default design', { exact: true })).toBeVisible();
  await expect(page.getByText('2 of 2 included')).toBeVisible();

  // Design and preview.
  await designBackground(page, FIRST);

  // Publish, and see the design on the public host.
  await publish(page, 'Publish');
  const publicUrl = new URL(origin);
  publicUrl.hostname = `${handle}.${publicUrl.hostname}`;
  const home = publicUrl.href;
  const visitor = await page.context().newPage();
  const first = await visitor.goto(home);
  expect(first?.status()).toBe(200);
  expect(first?.headers()['content-security-policy']).toContain("default-src 'none'");
  await expect(visitor.getByText('Hello VibeLog').first()).toBeVisible();
  await visitor.close();
  await expect.poll(() => publicBackground(page, home)).toBe(FIRST);

  // Change the design and publish again.
  await designBackground(page, SECOND);
  await publishFromStudio(page);
  await expect.poll(() => publicBackground(page, home)).toBe(SECOND);

  // Restore the first release (the list is newest first).
  const history = page.locator('details[data-disclosure-key="release-history"]');
  const openHistory = async () => {
    await expect(async () => {
      if (!(await history.evaluate((node) => (node as HTMLDetailsElement).open)))
        await history.locator(':scope > summary').click();
      expect(await history.evaluate((node) => (node as HTMLDetailsElement).open)).toBe(true);
    }).toPass({ timeout: 10_000 });
  };
  await page.reload();
  await openHistory();
  const releases = history.locator('.revision');
  await expect(releases).toHaveCount(2);
  await expect(releases.first().getByText('Live now', { exact: true })).toBeVisible();
  await releases.last().getByRole('button', { name: 'Restore live' }).click();
  await expect(page).toHaveURL(/\/dashboard(?:\?|$)/u);
  await openHistory();
  await expect(releases.last().getByText('Live now', { exact: true })).toBeVisible();
  await expect(releases.first().getByRole('button', { name: 'Restore live' })).toBeVisible();
  // The draft still holds the second design.
  await expect(page.getByText('Unpublished changes').first()).toBeVisible();
  await expect.poll(() => publicBackground(page, home)).toBe(FIRST);
});
