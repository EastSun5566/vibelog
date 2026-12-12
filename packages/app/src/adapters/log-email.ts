import type { TransactionalEmailSender } from '../ports/transactional-email.js';

/**
 * Writes the sign-in link to standard output instead of sending it, so a demo on one machine
 * needs no mail service. Anyone who can read the log can sign in as the recipient.
 */
export class LogTransactionalEmailSender implements TransactionalEmailSender {
  sendMagicLink(input: Parameters<TransactionalEmailSender['sendMagicLink']>[0]): Promise<void> {
    console.info(
      JSON.stringify({
        event: 'sign_in_link',
        to: input.to,
        url: input.url,
        expiresAt: input.expiresAt.toISOString(),
      }),
    );
    return Promise.resolve();
  }
}
