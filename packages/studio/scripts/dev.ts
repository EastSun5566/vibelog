// Runs a local Studio. Usage: pnpm --filter @vibelog/studio dev [synthetic-post-count]
import { startStudioHost } from './host.js';

const posts = process.argv[2] ? Number(process.argv[2]) : undefined;
const host = await startStudioHost({ posts, studioPort: 4173, previewPort: 4174 });
console.log(`Studio:  ${host.studioUrl}`);
console.log(`Preview: ${host.previewOrigin} (a separate origin)`);
const stop = () => {
  void host.close().then(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
