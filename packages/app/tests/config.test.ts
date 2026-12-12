import { describe, expect, it, vi } from 'vitest';
import { loadAppConfig, loadWorkerConfig } from '../src/config.js';

const baseEnv: NodeJS.ProcessEnv = {
  DATABASE_URL: 'postgresql://unused',
  OBJECT_STORE_ENDPOINT: 'https://unused.example.com',
  OBJECT_STORE_BUCKET: 'unused',
  OBJECT_STORE_ACCESS_KEY_ID: 'unused',
  OBJECT_STORE_SECRET_ACCESS_KEY: 'unused',
  VIBELOG_AI_PROVIDER: 'opencode-go',
  VIBELOG_AI_MODEL: 'qwen3.8-flash',
};

describe('maintenance stage config', () => {
  it('defaults to normal for self-hosting and accepts the rollout stages', () => {
    expect(loadWorkerConfig(baseEnv).maintenanceStage).toBe('normal');
    expect(
      loadWorkerConfig({ ...baseEnv, VIBELOG_MAINTENANCE_STAGE: 'draining' }).maintenanceStage,
    ).toBe('draining');
    expect(
      loadWorkerConfig({ ...baseEnv, VIBELOG_MAINTENANCE_STAGE: 'locked' }).maintenanceStage,
    ).toBe('locked');
  });
  it('rejects unknown stages', () => {
    expect(() => loadWorkerConfig({ ...baseEnv, VIBELOG_MAINTENANCE_STAGE: 'open' })).toThrow(
      'VIBELOG_MAINTENANCE_STAGE',
    );
  });
});

describe('pinned agent CLI version', () => {
  const env = {
    ...baseEnv,
    BETTER_AUTH_SECRET: 'test-secret-at-least-thirty-two-characters',
    EMAIL_PROVIDER: 'mailpit',
    MAILPIT_API_URL: 'http://localhost:8025',
    EMAIL_FROM: 'login@example.com',
  };
  it.each(['1.0.0', '10.20.30'])('accepts stable version %s', (version) => {
    expect(loadAppConfig({ ...env, VIBELOG_AGENT_CLI_VERSION: version }).agentCliVersion).toBe(
      version,
    );
  });
  it('leaves the agent prompt off for a CLI that speaks the retired API v1', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(
      loadAppConfig({ ...env, VIBELOG_AGENT_CLI_VERSION: '0.6.0' }).agentCliVersion,
    ).toBeUndefined();
    expect(warn).toHaveBeenCalledWith('agent_cli_version_retired', { version: '0.6.0' });
    warn.mockRestore();
  });
  it.each(['01.2.3', '1.02.3', '1.2.03', '1.2.3-beta', 'latest'])(
    'rejects invalid stable version %s',
    (version) => {
      expect(() => loadAppConfig({ ...env, VIBELOG_AGENT_CLI_VERSION: version })).toThrow(
        'pinned stable version',
      );
    },
  );
});

describe('object store config', () => {
  it('uses S3 by default, or a local directory given as an absolute path', () => {
    expect(loadWorkerConfig(baseEnv).objectStore).toMatchObject({ kind: 's3', bucket: 'unused' });
    expect(
      loadWorkerConfig({
        DATABASE_URL: 'postgresql://unused',
        NODE_ENV: 'production',
        OBJECT_STORE: 'filesystem',
        OBJECT_STORE_DIRECTORY: '/var/lib/vibelog',
      }).objectStore,
    ).toEqual({ kind: 'filesystem', directory: '/var/lib/vibelog' });
    expect(() =>
      loadWorkerConfig({
        ...baseEnv,
        OBJECT_STORE: 'filesystem',
        OBJECT_STORE_DIRECTORY: 'relative/objects',
      }),
    ).toThrow('absolute path');
    expect(() => loadWorkerConfig({ ...baseEnv, OBJECT_STORE: 'ftp' })).toThrow(
      'OBJECT_STORE must be s3 or filesystem',
    );
  });
});

describe('email provider config', () => {
  const env = {
    ...baseEnv,
    BETTER_AUTH_SECRET: 'test-secret-at-least-thirty-two-characters',
  };
  it('writes sign-in links to the log without a mail service, and warns', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const config = loadAppConfig({ ...env, EMAIL_PROVIDER: 'log' });
    expect(config.email).toEqual({ provider: 'log' });
    expect(config.emailFrom).toBe('VibeLog');
    expect(warn).toHaveBeenCalledWith('email_provider_log', expect.anything());
    warn.mockRestore();
  });
  it('needs a Resend key by default and rejects unknown providers', () => {
    expect(() => loadAppConfig({ ...env, EMAIL_FROM: 'login@example.com' })).toThrow(
      'RESEND_API_KEY is required',
    );
    expect(() => loadAppConfig({ ...env, EMAIL_PROVIDER: 'smtp' })).toThrow(
      'EMAIL_PROVIDER must be resend, mailpit or log',
    );
  });
});
