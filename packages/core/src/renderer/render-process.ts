// Entry point of a render process. It receives design jobs from the pool over IPC and answers each
// with a structured-clone-safe result. Unexpected failures end the process; the pool replaces it.
import { createJobRunner, type DesignJob } from './design-jobs.js';

const send = process.send?.bind(process);
if (!send) throw new Error('render-process must be started by the render process pool');
const run = createJobRunner();
process.on('message', (job: DesignJob) => {
  void run(job).then((result) => send(result));
});
process.on('disconnect', () => process.exit(0));
