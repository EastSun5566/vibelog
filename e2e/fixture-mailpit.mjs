// A stand-in for Mailpit's HTTP API, for running the e2e suite without Docker: it accepts
// POST /api/v1/send and lists the messages newest first, as Mailpit does.
import { createServer } from 'node:http';

/** @typedef {{ to?: { email: string }[]; Text?: string; text?: string }} SendRequest */

/** @type {{ id: string; to: string[]; text: string }[]} */
const messages = [];
const port = Number(process.env.MAILPIT_PORT ?? '8025');

const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://localhost');
  /** @param {number} status @param {unknown} body */
  const json = (status, body) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  };
  if (request.method === 'POST' && url.pathname === '/api/v1/send') {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (/** @type {string} */ chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      const message = /** @type {SendRequest} */ (JSON.parse(body));
      const id = String(messages.length + 1);
      messages.unshift({
        id,
        to: (message.to ?? []).map((to) => to.email),
        text: message.Text ?? message.text ?? '',
      });
      json(200, { ID: id });
    });
    return;
  }
  if (url.pathname === '/api/v1/messages') {
    json(200, {
      messages: messages.map(({ id, to }) => ({ ID: id, To: to.map((Address) => ({ Address })) })),
    });
    return;
  }
  const match = /^\/api\/v1\/message\/(.+)$/u.exec(url.pathname);
  const found = match && messages.find((message) => message.id === decodeURIComponent(match[1]));
  if (found) json(200, { Text: found.text });
  else json(404, { error: 'not found' });
});

server.listen(port, '127.0.0.1');
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
