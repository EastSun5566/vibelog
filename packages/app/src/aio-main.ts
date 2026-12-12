// One container for a demo or a small single-node install (ADR-033): PostgreSQL, the migrations,
// the web process and the worker, started and stopped by this process. Everything durable lives
// under VIBELOG_DATA_DIR: the database, the stored sites and the generated secrets.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const dataDirectory = process.env.VIBELOG_DATA_DIR ?? '/data';
const databaseDirectory = join(dataDirectory, 'postgres');
const databaseUser = 'vibelog';
const databaseName = 'vibelog';
const databasePort = 5432;
const webPort = Number.parseInt(process.env.PORT ?? '3000', 10);
const workerPort = webPort === 3001 ? 3002 : 3001;
const stopTimeoutMs = 25_000;

interface Secrets {
  databasePassword: string;
  betterAuthSecret: string;
}

/** Generated on the first start and kept with the data, so a restart keeps sessions valid. */
async function loadSecrets(): Promise<Secrets> {
  const file = join(dataDirectory, 'secrets.json');
  try {
    return JSON.parse(await readFile(file, 'utf8')) as Secrets;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
  }
  const secrets: Secrets = {
    databasePassword: randomBytes(24).toString('hex'),
    betterAuthSecret: randomBytes(32).toString('hex'),
  };
  await writeFile(file, JSON.stringify(secrets), { mode: 0o600, flag: 'wx' });
  return secrets;
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} exited with ${signal ?? String(code)}`));
    });
  });
}

async function initializeDatabase(password: string): Promise<void> {
  if (existsSync(join(databaseDirectory, 'PG_VERSION'))) return;
  const passwordFile = join(dataDirectory, '.initdb-password');
  await writeFile(passwordFile, password, { mode: 0o600 });
  try {
    await run('initdb', [
      '--pgdata',
      databaseDirectory,
      '--username',
      databaseUser,
      `--pwfile=${passwordFile}`,
      '--auth=scram-sha-256',
      '--encoding=UTF8',
      '--locale=C.UTF-8',
    ]);
  } finally {
    await rm(passwordFile, { force: true });
  }
}

/** Waits for PostgreSQL to accept connections, then creates the application database once. */
async function ensureDatabase(password: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const client = new pg.Client({
      host: '127.0.0.1',
      port: databasePort,
      user: databaseUser,
      password,
      database: 'postgres',
    });
    try {
      await client.connect();
      const found = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [
        databaseName,
      ]);
      if (found.rowCount === 0) await client.query(`CREATE DATABASE ${databaseName}`);
      return;
    } catch (cause) {
      if (Date.now() > deadline) throw cause;
      await new Promise((resolve) => setTimeout(resolve, 500));
    } finally {
      await client.end().catch(() => undefined);
    }
  }
}

const children = new Map<string, ChildProcess>();
let stopping = false;

function start(name: string, command: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(command, args, { env, stdio: 'inherit' });
  children.set(name, child);
  child.once('exit', (code, signal) => {
    children.delete(name);
    if (stopping) return;
    console.error('aio_process_exited', { name, code, signal });
    void stop(1);
  });
  return child;
}

function exited(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once('exit', () => {
      resolve();
    });
  });
}

async function stopChild(name: string, signal: NodeJS.Signals): Promise<void> {
  const child = children.get(name);
  if (!child) return;
  child.kill(signal);
  const timer = setTimeout(() => child.kill('SIGKILL'), stopTimeoutMs);
  await exited(child);
  clearTimeout(timer);
}

/** Stops the app processes first, then PostgreSQL (fast shutdown), then exits. */
async function stop(code: number): Promise<never> {
  if (!stopping) {
    stopping = true;
    await Promise.all([stopChild('web', 'SIGTERM'), stopChild('worker', 'SIGTERM')]);
    await stopChild('postgres', 'SIGINT');
  }
  process.exit(code);
}

process.once('SIGTERM', () => void stop(0));
process.once('SIGINT', () => void stop(0));

try {
  await mkdir(dataDirectory, { recursive: true });
  const secrets = await loadSecrets();
  await initializeDatabase(secrets.databasePassword);
  start(
    'postgres',
    'postgres',
    [
      '-D',
      databaseDirectory,
      '-c',
      'listen_addresses=127.0.0.1',
      '-c',
      `port=${String(databasePort)}`,
      '-c',
      'unix_socket_directories=',
    ],
    process.env,
  );
  await ensureDatabase(secrets.databasePassword);

  const databaseUrl = `postgresql://${databaseUser}:${secrets.databasePassword}@127.0.0.1:${String(databasePort)}/${databaseName}`;
  const script = (name: string) => fileURLToPath(new URL(`./${name}.js`, import.meta.url));
  await run(process.execPath, [script('migrate')], {
    ...process.env,
    DATABASE_MIGRATION_URL: databaseUrl,
  });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'production',
    DATABASE_URL: databaseUrl,
    OPERATION_QUEUE: 'postgres',
    OBJECT_STORE: 'filesystem',
    OBJECT_STORE_DIRECTORY: join(dataDirectory, 'artifacts'),
    BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? secrets.betterAuthSecret,
    EMAIL_PROVIDER: process.env.EMAIL_PROVIDER ?? (process.env.RESEND_API_KEY ? 'resend' : 'log'),
  };
  start('web', process.execPath, [script('web-main')], {
    ...env,
    HOST: process.env.HOST ?? '0.0.0.0',
    PORT: String(webPort),
  });
  start('worker', process.execPath, [script('worker-main')], {
    ...env,
    HOST: '127.0.0.1',
    PORT: String(workerPort),
  });
} catch (cause) {
  console.error('aio_start_failed', cause);
  await stop(1);
}
