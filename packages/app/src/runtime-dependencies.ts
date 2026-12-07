import { CloudTasksOperationQueue, DirectOperationQueue } from './adapters/cloud-tasks-queue.js';
import { MailpitTransactionalEmailSender } from './adapters/mailpit-email.js';
import { ResendTransactionalEmailSender } from './adapters/resend-email.js';
import { createArtifactStore } from './adapters/artifact-store.js';
import type { AppConfig, OperationRuntimeConfig } from './config.js';
import { AppDatabase } from './database.js';
import {
  AppOperationExecutor,
  DeferredOutboxDispatcher,
  DurableOutboxWorker,
  OutboxDispatcher,
} from './jobs.js';
import { DurablePreviewWorker, ProfilePreviewExecutor } from './profile-preview-jobs.js';
import { ProfilePreviewStore } from './profile-preview.js';
import { createV3Runtime } from './v3/runtime.js';
import { createPlaywrightInspector } from '@vibelog/engine/inspection';

function createCoreRuntimeDependencies(
  config: OperationRuntimeConfig,
  dispatch?: () => Promise<unknown>,
) {
  const database = new AppDatabase(config.databaseUrl);
  const artifactStore = createArtifactStore(config.objectStore);
  const v3 = createV3Runtime({
    database,
    artifacts: artifactStore,
    config,
    studioOrigin: config.appOrigin,
    // The web process queues generations; whichever process runs the operation executes them.
    scheduleGenerations: true,
    dispatch,
    inspector:
      config.inspection === 'chromium'
        ? createPlaywrightInspector({ executablePath: process.env.CHROMIUM_PATH })
        : undefined,
  });
  const executor = new AppOperationExecutor(database, artifactStore, config, v3);
  const previews = new ProfilePreviewStore(database);
  const previewExecutor = new ProfilePreviewExecutor(previews, artifactStore, config, {
    renderer: v3.renderer,
  });
  return { database, artifactStore, v3, executor, previews, previewExecutor };
}
export function createWebRuntimeDependencies(config: AppConfig) {
  // Generations queued by the Studio are handed to the worker by this process's dispatcher.
  const queued: { dispatcher?: OutboxDispatcher } = {};
  const core = createCoreRuntimeDependencies(
    config,
    () => queued.dispatcher?.dispatch() ?? Promise.resolve(),
  );
  const emailSender =
    config.email.provider === 'mailpit'
      ? new MailpitTransactionalEmailSender(
          config.email.apiUrl,
          config.emailFrom,
          config.emailReplyTo,
        )
      : new ResendTransactionalEmailSender(
          config.email.apiKey,
          config.emailFrom,
          config.emailReplyTo,
        );
  // With PostgreSQL polling the worker picks up queued previews itself.
  if (config.queueMode === 'postgres')
    return {
      ...core,
      dispatcher: new DeferredOutboxDispatcher(),
      previewQueue: null,
      emailSender,
    };
  const queue = config.cloudTasks
    ? new CloudTasksOperationQueue(config.cloudTasks)
    : new DirectOperationQueue(async (message) => {
        await core.executor.execute(message.operationId);
      });
  const previewQueue = config.cloudTasks
    ? new CloudTasksOperationQueue(config.cloudTasks, '/tasks/previews')
    : new DirectOperationQueue(async (message) => {
        await core.previewExecutor.execute(message.operationId);
      });
  const dispatcher = new OutboxDispatcher(core.database, queue);
  queued.dispatcher = dispatcher;
  return { ...core, queue, dispatcher, previewQueue, emailSender };
}
export function createWorkerRuntimeDependencies(config: OperationRuntimeConfig) {
  const core = createCoreRuntimeDependencies(config);
  if (config.queueMode === 'postgres') {
    const dispatcher = new DurableOutboxWorker(core.database, core.executor);
    const previewWorker = new DurablePreviewWorker(core.previews, core.previewExecutor);
    // Writers' own operations go first; an anonymous preview only runs when none are waiting.
    const durableWorker = {
      dispatch: async (limit?: number) =>
        (await dispatcher.dispatch(limit)) || (await previewWorker.dispatch()),
    };
    return { ...core, dispatcher, durableWorker };
  }
  const queue = config.cloudTasks
    ? new CloudTasksOperationQueue(config.cloudTasks)
    : new DirectOperationQueue(async (message) => {
        await core.executor.execute(message.operationId);
      });
  return { ...core, queue, dispatcher: new OutboxDispatcher(core.database, queue) };
}
