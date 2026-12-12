// Smoke test of the all-in-one image (ADR-033): one `docker run` with a data volume, sign-in
// through the link written to the log, a HackMD import from the fixture server, a publish, the
// blog on its public host, then a restart (state kept) and a clean stop.
import { execFileSync, spawn } from 'node:child_process';
import { chromium } from '@playwright/test';

const image = process.env.VIBELOG_AIO_IMAGE;
if (!image) throw new Error('VIBELOG_AIO_IMAGE is required');
const port = Number(process.env.AIO_PORT ?? 34200);
const origin = `http://localhost:${String(port)}`;
const container = `vibelog-aio-smoke-${String(process.pid)}`;
const volume = `${container}-data`;
const handle = `aio${String(Date.now() % 100_000)}`;

const docker = (args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
async function eventually(check, what, attempts = 120) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const value = await check();
    if (value) return value;
    await sleep(1000);
  }
  throw new Error(`Timed out waiting for ${what}`);
}
const healthy = async () => {
  try {
    return (await fetch(`${origin}/health`)).ok;
  } catch {
    return false;
  }
};

const fixture = spawn(process.execPath, ['e2e/fixture-hackmd.mjs'], { stdio: 'inherit' });
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH?.trim() || undefined,
});
try {
  docker([
    'run',
    '--detach',
    '--name',
    container,
    '--publish',
    `127.0.0.1:${String(port)}:3000`,
    '--volume',
    `${volume}:/data`,
    '--add-host',
    'host.docker.internal:host-gateway',
    '--env',
    `APP_ORIGIN=${origin}`,
    '--env',
    'HACKMD_BASE_URL=http://host.docker.internal:4400',
    '--env',
    'HACKMD_API_URL=http://host.docker.internal:4400/v1',
    image,
  ]);
  await eventually(healthy, 'the web process');
  if (docker(['exec', container, 'id', '-u']) === '0')
    throw new Error('The container runs as root');

  const page = await browser.newPage({ baseURL: origin });
  await page.goto('/auth/login');
  await page.getByLabel('Email').fill(`${handle}@example.com`);
  await page.getByRole('button', { name: 'Email me a sign-in link' }).click();
  const link = await eventually(
    () => {
      const logs = execFileSync('docker', ['logs', container], { encoding: 'utf8', stdio: 'pipe' });
      return /http:\/\/localhost:\d+\/api\/auth\/magic-link\/verify[^\s'"]+/u.exec(logs)?.[0];
    },
    'the sign-in link in the log',
    30,
  );
  await page.goto(link);

  await page.goto(`/@${handle}/edit`);
  await page.getByLabel(`HackMD API token for @${handle}`).fill(`token-for-${handle}`);
  await page.getByLabel('Blog address').fill(handle);
  await page.getByLabel('Blog language').fill('en');
  await page.getByRole('button', { name: 'Verify and open the editor' }).click();
  await page.waitForURL(/\/dashboard(?:\?|$)/u, { timeout: 120_000 });
  const publish = page.getByRole('button', { name: 'Publish first release' });
  await publish.waitFor({ timeout: 120_000 });
  await eventually(() => publish.isEnabled(), 'the publish button');
  await publish.click();
  await eventually(
    async () =>
      (await page.locator('[data-publish-button]').textContent())?.includes('Already current'),
    'the publish to finish',
  );

  const blog = `http://${handle}.localhost:${String(port)}/`;
  const readBlog = async () => {
    const visitor = await browser.newPage();
    try {
      const response = await visitor.goto(blog);
      return response?.status() === 200 && (await visitor.getByText('Hello VibeLog').count()) > 0;
    } finally {
      await visitor.close();
    }
  };
  await eventually(readBlog, 'the published blog');

  // State lives on the volume: after a restart the session and the published site remain.
  docker(['restart', '--time', '30', container]);
  await eventually(healthy, 'the web process after a restart');
  await page.goto('/dashboard');
  if (!/\/dashboard(?:\?|$)/u.test(page.url()))
    throw new Error('The session did not survive a restart');
  await eventually(readBlog, 'the published blog after a restart', 30);

  docker(['stop', '--time', '30', container]);
  const exitCode = docker(['inspect', container, '--format', '{{.State.ExitCode}}']);
  if (exitCode !== '0') throw new Error(`The container stopped with exit code ${exitCode}`);
  console.log('All-in-one smoke test passed');
} catch (cause) {
  try {
    console.error(docker(['logs', '--tail', '200', container]));
  } catch {
    // The container may not exist.
  }
  throw cause;
} finally {
  await browser.close();
  fixture.kill();
  try {
    docker(['rm', '--force', container]);
    docker(['volume', 'rm', '--force', volume]);
  } catch {
    // Already gone.
  }
}
