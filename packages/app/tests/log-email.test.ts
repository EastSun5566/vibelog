import { describe, expect, it, vi } from 'vitest';
import { LogTransactionalEmailSender } from '../src/adapters/log-email.js';

describe('log email sender', () => {
  it('writes the sign-in link to the log instead of sending it', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    await new LogTransactionalEmailSender().sendMagicLink({
      to: 'writer@example.com',
      url: 'http://localhost:3000/api/auth/magic-link/verify?token=abc',
      expiresAt: new Date('2026-12-12T00:10:00Z'),
      idempotencyKey: 'key',
    });
    expect(JSON.parse(String(info.mock.calls[0]?.[0]))).toEqual({
      event: 'sign_in_link',
      to: 'writer@example.com',
      url: 'http://localhost:3000/api/auth/magic-link/verify?token=abc',
      expiresAt: '2026-12-12T00:10:00.000Z',
    });
    info.mockRestore();
  });
});
