// Runs a local Studio. Usage: pnpm --filter @vibelog/app studio:dev [synthetic-post-count]
import { startStudioHost } from './studio-host.js';

const posts = process.argv[2] ? Number(process.argv[2]) : undefined;
// The scripted model streams at a readable pace so the progressive preview can be watched.
const host = await startStudioHost({
  posts,
  studioPort: 4173,
  previewPort: 4174,
  tokensPerSecond: 400,
});
console.log(`Studio:  ${host.studioUrl}`);
console.log(`Preview: ${host.previewOrigin} (a separate origin)`);
console.log(
  process.env.VIBELOG_AI_PROVIDER && process.env.VIBELOG_AI_MODEL
    ? `AI:      ${process.env.VIBELOG_AI_PROVIDER}/${process.env.VIBELOG_AI_MODEL}`
    : 'AI:      scripted editorial redesign (set VIBELOG_AI_PROVIDER and VIBELOG_AI_MODEL for a real model)',
);
const stop = () => {
  void host.close().then(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
