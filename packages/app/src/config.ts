import { getAiProviderNames } from '@vibelog/core';
import type { MaintenanceStage } from './maintenance.js';

export interface S3ObjectStoreConfig {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
}
/** S3-compatible storage, or a local directory for development and tests (never production). */
export type ObjectStoreConfig =
  | ({ kind: 's3' } & S3ObjectStoreConfig)
  | { kind: 'filesystem'; directory: string };
export type EmailConfig =
  | { provider: 'resend'; apiKey: string }
  | { provider: 'mailpit'; apiUrl: string };
export interface OperationRuntimeConfig {
  appOrigin: string;
  appHostname: string;
  databaseUrl: string;
  objectStore: ObjectStoreConfig;
  maintenanceStage: MaintenanceStage;
  queueMode: 'direct' | 'postgres' | 'cloud-tasks';
  operationPollIntervalMs: number;
  cloudTasks?: {
    project: string;
    location: string;
    queue: string;
    workerUrl: string;
    serviceAccountEmail: string;
  };
  taskQueueName?: string;
  hackmdBaseUrl: string;
  aiProvider: string;
  aiModel: string;
  aiFallbackModels: string[];
  /** AI designs for anonymous /@name previews per day, separate from writers' AI budget. */
  /**
   * Browser inspection for the design agent: `chromium` launches a local Chromium
   * (`CHROMIUM_PATH`) in the process that runs generations. Off by default: the image has no
   * browser and egress rules for it are not in place (ADR-024).
   */
  inspection: 'off' | 'chromium';
}
export interface AppConfig extends OperationRuntimeConfig {
  appOrigin: string;
  appHostname: string;
  previewOrigin: string;
  databaseUrl: string;
  betterAuthSecret: string;
  githubClientId?: string;
  githubClientSecret?: string;
  googleClientId?: string;
  googleClientSecret?: string;
  googleAnalyticsMeasurementId?: string;
  agentCliVersion?: string;
  /** HackMD API v1 base, used once per claim to learn whose API token a writer pasted. */
  hackmdApiUrl: string;
  email: EmailConfig;
  emailFrom: string;
  emailReplyTo: string;
  objectStore: ObjectStoreConfig;
  edgeSharedSecret?: string;
  aiUserDailyLimit: number;
  aiGlobalDailyLimit: number;
  /** New anonymous /@name previews one visitor IP may start per hour. */
  previewIpHourlyLimit: number;
  /** New anonymous /@name previews all visitors may start per day. */
  previewGlobalDailyLimit: number;
  aiProvider: string;
  aiModel: string;
  secureCookies: boolean;
}
function inspectionMode(value: string | undefined): 'off' | 'chromium' {
  const mode = value?.trim() ? value.trim() : 'off';
  if (mode !== 'off' && mode !== 'chromium')
    throw new Error('VIBELOG_INSPECTION must be off or chromium');
  return mode;
}
function objectStoreConfig(env: NodeJS.ProcessEnv): ObjectStoreConfig {
  const kind = env.OBJECT_STORE ?? 's3';
  if (kind === 'filesystem') {
    if (env.NODE_ENV === 'production')
      throw new Error('OBJECT_STORE=filesystem is for development and tests, not production');
    return { kind, directory: required(env, 'OBJECT_STORE_DIRECTORY') };
  }
  if (kind !== 's3') throw new Error('OBJECT_STORE must be s3 or filesystem');
  return {
    kind,
    endpoint: required(env, 'OBJECT_STORE_ENDPOINT'),
    region: env.OBJECT_STORE_REGION ?? 'auto',
    bucket: required(env, 'OBJECT_STORE_BUCKET'),
    accessKeyId: required(env, 'OBJECT_STORE_ACCESS_KEY_ID'),
    secretAccessKey: required(env, 'OBJECT_STORE_SECRET_ACCESS_KEY'),
    forcePathStyle: boolean(env.OBJECT_STORE_FORCE_PATH_STYLE, false),
  };
}
function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}
function optional(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value && value.length > 0 ? value : undefined;
}
function parseOrigin(value: string, name: string): URL {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== '/' || url.search || url.hash)
    throw new Error(`${name} must be an http(s) origin without a path`);
  return url;
}
function positiveInteger(value: string | undefined, fallback: number, name: string): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isSafeInteger(parsed) || parsed < 1)
    throw new Error(`${name} must be a positive integer`);
  return parsed;
}
function boolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error('Boolean configuration must be true or false');
}
function maintenanceStage(value: string | undefined): MaintenanceStage {
  if (value === undefined || value === 'normal') return 'normal';
  if (value === 'draining' || value === 'locked') return value;
  throw new Error('VIBELOG_MAINTENANCE_STAGE must be normal, draining, or locked');
}
function stringArray(value: string | undefined, name: string): string[] {
  if (value === undefined || value.trim().length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`${name} must be a JSON array of model IDs`);
  }
  if (
    !Array.isArray(parsed) ||
    parsed.some((item) => typeof item !== 'string' || item.trim().length === 0)
  )
    throw new Error(`${name} must be a JSON array of non-empty model IDs`);
  const models = parsed.map((item) => (item as string).trim());
  if (new Set(models).size !== models.length)
    throw new Error(`${name} must not contain duplicate model IDs`);
  return models;
}

function loadOperationRuntimeConfig(env: NodeJS.ProcessEnv): OperationRuntimeConfig {
  const origin = parseOrigin(env.APP_ORIGIN ?? 'http://app.localtest.me:3000', 'APP_ORIGIN');
  const aiProvider = env.VIBELOG_AI_PROVIDER ?? 'openai';
  if (!getAiProviderNames().includes(aiProvider))
    throw new Error(`VIBELOG_AI_PROVIDER is not in the pi-ai catalog: ${aiProvider}`);
  const aiModel = env.VIBELOG_AI_MODEL ?? 'gpt-4o-mini';
  const aiFallbackModels = stringArray(
    env.VIBELOG_AI_FALLBACK_MODELS,
    'VIBELOG_AI_FALLBACK_MODELS',
  );
  if (aiFallbackModels.includes(aiModel))
    throw new Error('VIBELOG_AI_FALLBACK_MODELS must not repeat VIBELOG_AI_MODEL');
  const queueMode = env.OPERATION_QUEUE ?? 'direct';
  if (!['direct', 'postgres', 'cloud-tasks'].includes(queueMode))
    throw new Error('OPERATION_QUEUE must be direct, postgres, or cloud-tasks');
  const cloudTasks =
    queueMode === 'cloud-tasks'
      ? {
          project: required(env, 'CLOUD_TASKS_PROJECT'),
          location: required(env, 'CLOUD_TASKS_LOCATION'),
          queue: required(env, 'CLOUD_TASKS_QUEUE'),
          workerUrl: required(env, 'WORKER_URL'),
          serviceAccountEmail: required(env, 'CLOUD_TASKS_SERVICE_ACCOUNT_EMAIL'),
        }
      : undefined;
  return {
    appOrigin: origin.origin,
    appHostname: origin.hostname,
    databaseUrl: required(env, 'DATABASE_URL'),
    maintenanceStage: maintenanceStage(env.VIBELOG_MAINTENANCE_STAGE),
    objectStore: objectStoreConfig(env),
    queueMode: queueMode as OperationRuntimeConfig['queueMode'],
    inspection: inspectionMode(env.VIBELOG_INSPECTION),
    operationPollIntervalMs: positiveInteger(
      env.OPERATION_POLL_INTERVAL_MS,
      1000,
      'OPERATION_POLL_INTERVAL_MS',
    ),
    cloudTasks,
    taskQueueName: optional(env, 'TASK_QUEUE_NAME'),
    hackmdBaseUrl: parseOrigin(env.HACKMD_BASE_URL ?? 'https://hackmd.io', 'HACKMD_BASE_URL')
      .origin,
    aiProvider,
    aiModel,
    aiFallbackModels,
  };
}
export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): OperationRuntimeConfig {
  return loadOperationRuntimeConfig(env);
}
export function loadAppConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const runtime = loadOperationRuntimeConfig(env);
  const origin = new URL(runtime.appOrigin);
  const previewOrigin =
    optional(env, 'PREVIEW_ORIGIN') ??
    `${origin.protocol}//preview.${origin.hostname}${origin.port ? `:${origin.port}` : ''}`;
  parseOrigin(previewOrigin, 'PREVIEW_ORIGIN');
  const betterAuthSecret = required(env, 'BETTER_AUTH_SECRET');
  if (betterAuthSecret.length < 32)
    throw new Error('BETTER_AUTH_SECRET must be at least 32 characters');
  const googleAnalyticsMeasurementId = optional(env, 'GOOGLE_ANALYTICS_MEASUREMENT_ID');
  const pinnedCliVersion = optional(env, 'VIBELOG_AGENT_CLI_VERSION');
  if (
    pinnedCliVersion &&
    !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(pinnedCliVersion)
  )
    throw new Error('VIBELOG_AGENT_CLI_VERSION must be a pinned stable version');
  // CLI 0.x speaks the retired agent API v1 (ADR-027): the agent prompt stays off until a
  // 1.x CLI is published and pinned, rather than sending agents to retired endpoints.
  const agentCliVersion = pinnedCliVersion?.startsWith('0.') ? undefined : pinnedCliVersion;
  if (pinnedCliVersion && !agentCliVersion)
    console.warn('agent_cli_version_retired', { version: pinnedCliVersion });
  if (googleAnalyticsMeasurementId && !/^G-[A-Z0-9]+$/u.test(googleAnalyticsMeasurementId))
    throw new Error('GOOGLE_ANALYTICS_MEASUREMENT_ID must be a GA4 measurement ID');
  const emailProvider = env.EMAIL_PROVIDER ?? 'resend';
  if (!['resend', 'mailpit'].includes(emailProvider))
    throw new Error('EMAIL_PROVIDER must be resend or mailpit');
  const email: EmailConfig =
    emailProvider === 'mailpit'
      ? {
          provider: 'mailpit',
          apiUrl: parseOrigin(required(env, 'MAILPIT_API_URL'), 'MAILPIT_API_URL').origin,
        }
      : { provider: 'resend', apiKey: required(env, 'RESEND_API_KEY') };
  return {
    ...runtime,
    previewOrigin,
    betterAuthSecret,
    githubClientId: optional(env, 'GITHUB_CLIENT_ID'),
    githubClientSecret: optional(env, 'GITHUB_CLIENT_SECRET'),
    googleClientId: optional(env, 'GOOGLE_CLIENT_ID'),
    googleClientSecret: optional(env, 'GOOGLE_CLIENT_SECRET'),
    googleAnalyticsMeasurementId,
    agentCliVersion,
    hackmdApiUrl: new URL(env.HACKMD_API_URL ?? 'https://api.hackmd.io/v1').href.replace(
      /\/$/u,
      '',
    ),
    email,
    emailFrom: required(env, 'EMAIL_FROM'),
    emailReplyTo: env.EMAIL_REPLY_TO ?? 'support@example.com',
    edgeSharedSecret: optional(env, 'EDGE_SHARED_SECRET'),
    aiUserDailyLimit: positiveInteger(
      env.VIBELOG_AI_USER_DAILY_LIMIT,
      20,
      'VIBELOG_AI_USER_DAILY_LIMIT',
    ),
    aiGlobalDailyLimit: positiveInteger(
      env.VIBELOG_AI_GLOBAL_DAILY_LIMIT,
      200,
      'VIBELOG_AI_GLOBAL_DAILY_LIMIT',
    ),
    previewIpHourlyLimit: positiveInteger(
      env.VIBELOG_PREVIEW_IP_HOURLY_LIMIT,
      5,
      'VIBELOG_PREVIEW_IP_HOURLY_LIMIT',
    ),
    previewGlobalDailyLimit: positiveInteger(
      env.VIBELOG_PREVIEW_GLOBAL_DAILY_LIMIT,
      200,
      'VIBELOG_PREVIEW_GLOBAL_DAILY_LIMIT',
    ),
    secureCookies: origin.protocol === 'https:',
  };
}
