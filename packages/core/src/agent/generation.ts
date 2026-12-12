import { randomUUID } from 'node:crypto';
import {
  validateToolCall,
  type AssistantMessage,
  type ImageContent,
  type Message,
  type ToolResultMessage,
} from '@earendil-works/pi-ai';
import {
  DEFAULT_VIEWPORTS,
  type InspectionResult,
  type Inspector,
  type Viewport,
} from '../inspection/types.js';
import type { Diagnostic } from '../shared/diagnostics.js';
import { ENGINE_VERSION } from '../version.js';
import { PreviewError, type PreviewService } from '../preview/session.js';
import type { WorkspaceState } from '../workspace/transaction.js';
import type { AgentModel } from './model.js';
import {
  agentSystemPrompt,
  agentUserMessage,
  DEFAULT_AGENT_BUDGETS,
  type AgentBudgets,
  type GenerationStrategy,
} from './prompt.js';
import { changeScope } from './scope.js';
import {
  agentTools,
  describeToolCall,
  inspectionReport,
  isAgentTool,
  runAgentTool,
  type AgentWorkspace,
} from './tools.js';
import { createChangeStream, type FileDelta } from './change-stream.js';
import { createThinkingStream, type ThinkingProgress } from './thinking-stream.js';

export type GenerationStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export type GenerationErrorCode =
  /** A budget (model turns, tool calls, tokens or time) ran out before the agent finished. */
  | 'budget-exhausted'
  /** The model provider failed (HTTP, network, configuration, output limit). */
  | 'provider'
  /** Another change reached the draft while the agent worked; nothing was overwritten. */
  | 'draft-changed'
  /** The blog's content changed while the agent worked. */
  | 'content-changed'
  /** The process running the generation stopped. */
  | 'interrupted'
  /** A single-shot generation's one change did not pass validation. */
  | 'invalid-design'
  | 'internal';

/**
 * The generation event protocol (spec §16), sent to the Studio over SSE. `seq` increases by one
 * per generation. Fields beyond the spec are additions: `title` (the activity line),
 * `ok`, `changed`, `code` and `recoverable`. `file.delta` carries a file change the model is still
 * writing; it is shown, never applied (ADR-022).
 */
export type GenerationEvent =
  | { type: 'session.started'; sessionId: string; seq: number }
  | { type: 'assistant.delta'; text: string; seq: number }
  /** The model is reasoning before it answers: progress and an excerpt, not the reasoning. */
  | (ThinkingProgress & { seq: number })
  | { type: 'tool.started'; toolCallId: string; name: string; title: string; seq: number }
  | (FileDelta & { seq: number })
  | { type: 'diagnostics.updated'; diagnostics: Diagnostic[]; seq: number }
  | {
      type: 'preview.updated';
      workspaceSequence: number;
      previewRevision: string;
      changedPaths: string[];
      seq: number;
    }
  | { type: 'tool.completed'; toolCallId: string; ok: boolean; seq: number }
  /** A browser inspection finished (Phase 6); `automatic` when the platform ran it. */
  | {
      type: 'inspection.completed';
      workspaceSequence: number;
      previewRevision: string;
      errors: number;
      warnings: number;
      durationMs: number;
      automatic: boolean;
      seq: number;
    }
  | { type: 'session.completed'; designRevisionId: string; changed: boolean; seq: number }
  | {
      type: 'session.failed';
      error: string;
      code: GenerationErrorCode;
      recoverable: boolean;
      seq: number;
    }
  | { type: 'session.cancelled'; recoverable: boolean; seq: number };

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type GenerationEventBody = DistributiveOmit<GenerationEvent, 'seq'>;

const TERMINAL: ReadonlySet<GenerationStatus> = new Set(['completed', 'failed', 'cancelled']);
export const isTerminal = (status: GenerationStatus) => TERMINAL.has(status);

/** The one event that ends a generation's stream. */
export const isTerminalEvent = (event: GenerationEvent) =>
  event.type === 'session.completed' ||
  event.type === 'session.failed' ||
  event.type === 'session.cancelled';

/** What a run cost and how fast it showed progress (spec §27), in milliseconds from the start. */
export interface GenerationMetrics {
  firstActivityMs: number | null;
  firstPreviewMs: number | null;
  durationMs: number | null;
  /** `apply_changes` calls that validation rejected. */
  validationFailures: number;
  inspections: number;
  inspectionMs: number;
  screenshots: number;
  /** Errors the last browser inspection found, if there was one. */
  lastInspectionErrors: number | null;
}

/** One design agent run. Everything it was started from is fixed (spec §18). */
export interface Generation {
  id: string;
  blogId: string;
  ownerId: string;
  /** The preview session the agent edits; the writer watches its preview. */
  previewSessionId: string;
  contentSnapshotId: string;
  baseDesignRevisionId: string;
  provider: string;
  model: string;
  prompt: string;
  engineVersion: string;
  status: GenerationStatus;
  createdAt: string;
  finishedAt: string | null;
  /** The committed revision, when completed (the base revision when nothing changed). */
  designRevisionId: string | null;
  error: { code: GenerationErrorCode; message: string } | null;
  /**
   * After a failure or cancellation: the preview still holds the agent's last accepted design,
   * which the writer can accept (commit) or discard.
   */
  recoverable: boolean;
  /** Set when the writer accepted a recoverable result. */
  acceptedRevisionId: string | null;
  /** The last workspace sequence the agent's changes produced. */
  workspaceSequence: number | null;
  usage: { modelCalls: number; toolCalls: number; inputTokens: number; outputTokens: number };
  strategy: GenerationStrategy;
  metrics: GenerationMetrics;
  /** How many times a process started running it; a second start means the first one died. */
  executions: number;
}

/** Where generations and their events live: memory here, database tables in Phase 7. */
export interface GenerationStore {
  /** Stores a new generation unless the blog has a queued or running one; false then. */
  create(generation: Generation): Promise<boolean>;
  get(id: string): Promise<Generation | null>;
  /** Replaces the record; a queued or running copy is ignored once the generation has ended. */
  update(generation: Generation): Promise<void>;
  remove(id: string): Promise<void>;
  /** Generations that are queued or running, in any process. */
  unfinished(): Promise<Generation[]>;
  /**
   * Appends an event with the next sequence number. Once the generation has ended, only its
   * terminal event is accepted; anything else is refused with `GenerationEndedError`, so a run
   * that another process ended cannot add to its log.
   */
  append(id: string, event: GenerationEventBody): Promise<GenerationEvent>;
  /**
   * Events after `afterSeq`, oldest first. `firstSeq` is the oldest event still kept: when it is
   * past `afterSeq + 1`, events were dropped and the reader should start from a snapshot.
   */
  events(
    id: string,
    afterSeq: number,
    limit: number,
  ): Promise<{ events: GenerationEvent[]; firstSeq: number | null }>;
  /** Resolves when there are events after `afterSeq`, the timeout passes or `signal` aborts. */
  wait(
    id: string,
    afterSeq: number,
    options: { signal?: AbortSignal; timeoutMs: number },
  ): Promise<void>;
  /** A cancel flag, checked between steps by whichever process runs the generation. */
  requestCancel(id: string): Promise<void>;
  cancelRequested(id: string): Promise<boolean>;
  /** Deletes finished generations and their events finished before `before`. */
  prune(before: string): Promise<number>;
}

export class GenerationError extends Error {
  constructor(
    /** `quota-exceeded` comes from the host's own limits on how often generations may start. */
    readonly code: 'not-found' | 'busy' | 'not-recoverable' | 'quota-exceeded',
    message: string,
  ) {
    super(message);
    this.name = 'GenerationError';
  }
}

/** The generation has ended: its event log takes nothing after the terminal event. */
export class GenerationEndedError extends Error {
  constructor(id: string) {
    super(`Generation ${id} has ended`);
    this.name = 'GenerationEndedError';
  }
}

export interface GenerationServiceOptions {
  preview: PreviewService;
  store: GenerationStore;
  /** The model for a blog's generations. */
  model: (blogId: string) => AgentModel;
  budgets?: Partial<AgentBudgets>;
  /** Browser inspection (Phase 6); without it the agent has no inspect tool. */
  inspector?: Inspector;
  /** Default: `tools-and-inspection` with an inspector, `tools` without. */
  strategy?: GenerationStrategy;
  /**
   * Offers `apply_changes` in its text form, whose file text streams with every provider
   * (ADR-031). Default true; false offers the JSON `changes` array.
   */
  patchFormat?: boolean;
  /**
   * Hands a started generation to another process (a worker), which runs it with `execute`.
   * Without it, `start` runs the generation in this process.
   */
  schedule?: (generation: Generation) => Promise<void>;
  /** How often a run checks the store for a cancel requested from another process. */
  cancelPollMs?: number;
  now?: () => Date;
  /** How long finished generations and their events are kept by `prune`. */
  retentionMs?: number;
}

export interface GenerationService {
  /** Starts a run on the writer's preview session and returns at once. */
  start(input: {
    previewSessionId: string;
    userId: string;
    prompt: string;
    /** Drop the session's unsaved edits first. */
    discard?: boolean;
  }): Promise<Generation>;
  get(id: string, userId: string): Promise<Generation>;
  /** Requests cancellation; the run stops at its next step and the model request is aborted. */
  cancel(id: string, userId: string): Promise<Generation>;
  /** Commits a recoverable result as an `ai` revision with the generation's prompt. */
  accept(id: string, userId: string): Promise<Generation>;
  /**
   * Runs a scheduled generation in this process and resolves when it has ended. A generation
   * that a process already started (and that has not ended) is marked failed (`interrupted`)
   * instead: its first run died, and the writer can accept or discard its last design.
   */
  execute(id: string): Promise<Generation>;
  /** Resolves with the final generation once a run started here has finished. */
  finished(id: string): Promise<Generation | null>;
  /**
   * Marks runs that no process is running any more (after a restart) as failed and releases
   * their preview sessions; their last accepted design stays recoverable.
   */
  recoverInterrupted(): Promise<number>;
  prune(): Promise<number>;
}

const TEXT_FLUSH_MS = 120;
const TEXT_FLUSH_CHARS = 400;

const safe = (cause: unknown) =>
  (cause instanceof Error ? cause.message : String(cause)).replaceAll(/\s+/gu, ' ').slice(0, 500);

/**
 * Generation sessions: one natural-language request, one agent run over the same workspace
 * transactions the source editor uses, progressively visible in the writer's preview (ADR-022).
 */
export function createGenerationService(options: GenerationServiceOptions): GenerationService {
  const { preview, store } = options;
  const budgets: AgentBudgets = { ...DEFAULT_AGENT_BUDGETS, ...options.budgets };
  const now = options.now ?? (() => new Date());
  const retention = options.retentionMs ?? 24 * 60 * 60 * 1000;
  const running = new Map<string, { controller: AbortController; done: Promise<Generation> }>();
  const cancelPollMs = options.cancelPollMs ?? 1000;
  const { inspector } = options;
  const strategy: GenerationStrategy =
    options.strategy ?? (inspector ? 'tools-and-inspection' : 'tools');
  if (strategy === 'tools-and-inspection' && !inspector)
    throw new Error('The tools-and-inspection strategy needs an inspector');

  const owned = async (id: string, userId: string) => {
    const generation = await store.get(id);
    if (generation?.ownerId !== userId)
      throw new GenerationError('not-found', 'No such generation');
    return generation;
  };

  /** The one place a generation reaches a terminal state, with its one terminal event. */
  const finish = async (
    generation: Generation,
    end:
      | { status: 'completed'; designRevisionId: string; changed: boolean }
      | { status: 'failed'; code: GenerationErrorCode; message: string; recoverable: boolean }
      | { status: 'cancelled'; recoverable: boolean },
  ): Promise<Generation> => {
    const latest = (await store.get(generation.id)) ?? generation;
    if (isTerminal(latest.status)) return latest;
    const final: Generation = {
      ...latest,
      usage: generation.usage,
      metrics: {
        ...generation.metrics,
        durationMs: now().getTime() - Date.parse(generation.createdAt),
      },
      workspaceSequence: generation.workspaceSequence,
      status: end.status,
      finishedAt: now().toISOString(),
      designRevisionId: end.status === 'completed' ? end.designRevisionId : null,
      error: end.status === 'failed' ? { code: end.code, message: end.message } : null,
      recoverable: end.status === 'completed' ? false : end.recoverable,
    };
    await store.update(final);
    await store.append(
      generation.id,
      end.status === 'completed'
        ? {
            type: 'session.completed',
            designRevisionId: end.designRevisionId,
            changed: end.changed,
          }
        : end.status === 'failed'
          ? {
              type: 'session.failed',
              error: end.message,
              code: end.code,
              recoverable: end.recoverable,
            }
          : { type: 'session.cancelled', recoverable: end.recoverable },
    );
    return final;
  };

  /** Ends the agent's hold on the preview session; the outcome decides whether to commit. */
  const release = async (
    generation: Generation,
    outcome:
      | { kind: 'done' }
      | { kind: 'cancelled' }
      | { kind: 'failed'; code: GenerationErrorCode; message: string },
  ): Promise<Generation> => {
    try {
      const ended = await preview.endGeneration(
        generation.previewSessionId,
        generation.id,
        outcome.kind === 'done' ? { prompt: generation.prompt } : null,
      );
      if (outcome.kind === 'done')
        return await finish(generation, {
          status: 'completed',
          designRevisionId: ended.revision.id,
          changed: ended.changed,
        });
      const recoverable = ended.session.unsaved;
      return await (outcome.kind === 'cancelled'
        ? finish(generation, { status: 'cancelled', recoverable })
        : finish(generation, {
            status: 'failed',
            code: outcome.code,
            message: outcome.message,
            recoverable,
          }));
    } catch (cause) {
      // The hold has ended either way; a refused commit leaves the design in the preview.
      if (
        cause instanceof PreviewError &&
        (cause.code === 'draft-changed' || cause.code === 'content-changed')
      )
        return finish(generation, {
          status: 'failed',
          code: cause.code,
          message: cause.message,
          recoverable: true,
        });
      return finish(generation, {
        status: 'failed',
        code: 'internal',
        message: safe(cause),
        recoverable: false,
      });
    }
  };

  const run = async (
    generation: Generation,
    model: AgentModel,
    start: { state: WorkspaceState; content: AgentWorkspace['content']; currentRoute: string },
    controller: AbortController,
  ): Promise<Generation> => {
    const deadline = AbortSignal.timeout(budgets.deadlineMs);
    const signal = AbortSignal.any([controller.signal, deadline]);
    const { id, previewSessionId } = generation;
    /**
     * Set when another process ended this run: a worker that took the operation over after this
     * one's lease ran out marked it interrupted. The record and its terminal event are theirs, so
     * this run stops and writes nothing more.
     */
    let endedElsewhere = false;
    /** Cancelled by the writer, or ended by another process; both reach this one through the store. */
    const shouldStop = async () => {
      if (await store.cancelRequested(id)) return true;
      const stored = await store.get(id);
      if (stored && !isTerminal(stored.status)) return false;
      endedElsewhere = true;
      return true;
    };
    const poll = setInterval(() => {
      void shouldStop().then(
        (stop) => {
          if (stop) controller.abort(new DOMException('Cancelled by the writer', 'AbortError'));
        },
        () => undefined,
      );
    }, cancelPollMs);
    let current = start.state;
    const started = Date.parse(generation.createdAt);
    const since = () => now().getTime() - started;
    const { metrics } = generation;
    /** The design the last inspection saw (or the start): what a new change is compared with. */
    let inspected = start.state;
    let screenshotsLeft = budgets.maxScreenshots;
    const inspect = async (
      input: { routes?: string[]; viewports?: Viewport[]; screenshot: boolean },
      automatic: boolean,
    ): Promise<{ result: InspectionResult; images: ImageContent[] }> => {
      if (!inspector) throw new Error('Browser inspection is not available');
      if (metrics.inspections >= budgets.maxInspections)
        throw new Error(
          `The browser inspection budget (${String(budgets.maxInspections)}) is used up`,
        );
      metrics.inspections += 1;
      const source = await preview.source(previewSessionId, generation.ownerId);
      const screenshots = input.screenshot && model.images ? Math.min(screenshotsLeft, 2) : 0;
      const result = await inspector.inspect(
        source,
        {
          routes: input.routes ?? source.routes.slice(0, 2),
          viewports: input.viewports ?? [...DEFAULT_VIEWPORTS],
          screenshots,
        },
        { signal },
      );
      inspected = current;
      screenshotsLeft -= result.screenshots.length;
      metrics.screenshots += result.screenshots.length;
      metrics.inspectionMs += result.durationMs;
      const errors = result.diagnostics.filter((item) => item.severity === 'error').length;
      metrics.lastInspectionErrors = errors;
      await emit({
        type: 'inspection.completed',
        workspaceSequence: result.sequence,
        previewRevision: result.previewRevision,
        errors,
        warnings: result.diagnostics.length - errors,
        durationMs: result.durationMs,
        automatic,
      });
      return {
        result,
        images: result.screenshots.map((shot) => ({
          type: 'image' as const,
          data: shot.data,
          mimeType: shot.mimeType,
        })),
      };
    };
    const workspace: AgentWorkspace = {
      content: start.content,
      current: () => current,
      async apply(input) {
        const result = await preview.applyGeneration(previewSessionId, id, input);
        if (result.ok) current = result.state;
        return result;
      },
      validate: () => preview.validateGeneration(previewSessionId, id),
      ...(strategy === 'tools-and-inspection'
        ? { inspect: (input: Parameters<typeof inspect>[0]) => inspect(input, false) }
        : {}),
    };
    const tools = agentTools({
      inspection: strategy === 'tools-and-inspection',
      singleShot: strategy === 'single-shot',
      patch: options.patchFormat ?? true,
    });

    let text = '';
    let textTimer: ReturnType<typeof setTimeout> | undefined;
    let appending = Promise.resolve();
    const emit = (event: GenerationEventBody) => {
      if (
        metrics.firstActivityMs === null &&
        (event.type === 'assistant.delta' ||
          event.type === 'file.delta' ||
          event.type === 'tool.started')
      )
        metrics.firstActivityMs = since();
      if (metrics.firstPreviewMs === null && event.type === 'preview.updated')
        metrics.firstPreviewMs = since();
      if (endedElsewhere) return appending;
      appending = appending.then(() =>
        store.append(id, event).then(
          () => undefined,
          (cause: unknown) => {
            if (!(cause instanceof GenerationEndedError)) throw cause;
            endedElsewhere = true;
            controller.abort(new DOMException('Ended by another process', 'AbortError'));
          },
        ),
      );
      return appending;
    };
    const flushText = () => {
      clearTimeout(textTimer);
      textTimer = undefined;
      if (!text) return appending;
      const chunk = text;
      text = '';
      return emit({ type: 'assistant.delta', text: chunk });
    };
    const stopRequested = async () => controller.signal.aborted || (await shouldStop());

    const messages: Message[] = [
      {
        role: 'user',
        content: agentUserMessage({
          prompt: generation.prompt,
          state: current,
          currentRoute: start.currentRoute,
        }),
        timestamp: Date.now(),
      },
    ];
    const systemPrompt = agentSystemPrompt(budgets, strategy);
    let outcome:
      | { kind: 'done' }
      | { kind: 'cancelled' }
      | { kind: 'failed'; code: GenerationErrorCode; message: string }
      | null = null;
    const budget = (what: string) => ({
      kind: 'failed' as const,
      code: 'budget-exhausted' as const,
      message: `The ${what} budget ran out before the design was finished`,
    });

    let lastApplyOk = false;
    /** Inspects the design; returns the repair request when it found errors. */
    const automaticInspection = async (screenshot: boolean): Promise<Message | null> => {
      const toolCallId = `inspection-${String(metrics.inspections + 1)}`;
      await emit({
        type: 'tool.started',
        toolCallId,
        name: 'inspect_preview',
        title: 'Checking the pages in a browser',
      });
      try {
        const { result, images } = await inspect({ screenshot }, true);
        if (result.diagnostics.length)
          await emit({ type: 'diagnostics.updated', diagnostics: result.diagnostics });
        const report = inspectionReport(result);
        await emit({ type: 'tool.completed', toolCallId, ok: report.ok });
        if (report.ok) return null;
        return {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `The platform rendered your design in a browser and found problems:\n${JSON.stringify(report)}\nFix the errors with apply_changes (the workspace is at sequence ${String(current.sequence)}), then reply with your summary.`,
            },
            ...images,
          ],
          timestamp: Date.now(),
        };
      } catch {
        // A failed inspection does not fail the design, which passed validation; after a
        // cancellation the caller sees the aborted signal.
        await emit({ type: 'tool.completed', toolCallId, ok: false });
        return null;
      }
    };

    try {
      for (let turn = 0; outcome === null; turn += 1) {
        if (await stopRequested()) {
          outcome = { kind: 'cancelled' };
          break;
        }
        if (deadline.aborted) {
          outcome = budget('time');
          break;
        }
        if (turn >= budgets.maxModelTurns) {
          outcome = budget('model turn');
          break;
        }
        if (generation.usage.inputTokens + generation.usage.outputTokens >= budgets.maxTokens) {
          outcome = budget('token');
          break;
        }

        generation.usage.modelCalls += 1;
        const call = model.call({ systemPrompt, messages, tools }, { signal, sessionId: id });
        let response: AssistantMessage;
        const changes = createChangeStream({ emit: (delta) => void emit(delta) });
        const thinking = createThinkingStream({ emit: (progress) => void emit(progress) });
        try {
          for await (const event of call.events) {
            thinking.update(event);
            changes.update(event);
            if (event.type !== 'text_delta') continue;
            text += event.delta;
            if (text.length >= TEXT_FLUSH_CHARS) void flushText();
            else textTimer ??= setTimeout(() => void flushText(), TEXT_FLUSH_MS);
          }
          response = await call.events.result();
          thinking.dispose();
          changes.flush();
        } catch (cause) {
          thinking.dispose();
          changes.dispose();
          if (signal.aborted) {
            outcome = (await stopRequested()) ? { kind: 'cancelled' } : budget('time');
          } else
            outcome = { kind: 'failed', code: 'provider', message: call.failure(cause).message };
          break;
        }
        await flushText();
        generation.usage.inputTokens += response.usage.input;
        generation.usage.outputTokens += response.usage.output;
        if (response.stopReason === 'aborted' || signal.aborted) {
          outcome = (await stopRequested()) ? { kind: 'cancelled' } : budget('time');
          break;
        }
        if (response.stopReason === 'error') {
          outcome = {
            kind: 'failed',
            code: 'provider',
            message: call.failure(response.errorMessage ?? 'The model request failed').message,
          };
          break;
        }
        messages.push(response);
        const calls = response.content.filter((block) => block.type === 'toolCall');
        if (!calls.length) {
          if (response.stopReason === 'length') {
            outcome = {
              kind: 'failed',
              code: 'provider',
              message: 'The model reached its output limit',
            };
            break;
          }
          // The agent is done. A layout change nobody inspected is inspected now (spec §17), and
          // the errors go back to the agent while it still has a turn to fix them.
          const scope = changeScope(inspected.workspace, current.workspace);
          if (
            strategy === 'tools-and-inspection' &&
            (scope === 'layout' || scope === 'redesign') &&
            metrics.inspections < budgets.maxInspections &&
            turn + 1 < budgets.maxModelTurns
          ) {
            const repair = await automaticInspection(scope === 'redesign');
            if (signal.aborted) {
              outcome = (await stopRequested()) ? { kind: 'cancelled' } : budget('time');
              break;
            }
            if (repair) {
              messages.push(repair);
              continue;
            }
          }
          outcome = { kind: 'done' };
          break;
        }

        let exhausted = false;
        for (const toolCall of calls) {
          const result = (
            content: string,
            isError: boolean,
            images: ImageContent[] = [],
          ): ToolResultMessage => ({
            role: 'toolResult',
            toolCallId: toolCall.id,
            toolName: toolCall.name,
            content: [{ type: 'text', text: content }, ...images],
            isError,
            timestamp: Date.now(),
          });
          if (exhausted || generation.usage.toolCalls >= budgets.maxToolCalls) {
            exhausted = true;
            messages.push(result('Not run: the tool call budget is used up.', true));
            continue;
          }
          if (await stopRequested()) break;
          generation.usage.toolCalls += 1;
          await emit({
            type: 'tool.started',
            toolCallId: toolCall.id,
            name: toolCall.name,
            title: describeToolCall(toolCall.name, toolCall.arguments),
          });
          let ok = false;
          if (!isAgentTool(toolCall.name)) {
            messages.push(result(`Unknown tool ${toolCall.name}`, true));
          } else {
            let args: Record<string, unknown> | null = null;
            try {
              args = validateToolCall(tools, toolCall) as Record<string, unknown>;
            } catch (cause) {
              messages.push(result(`Invalid arguments: ${safe(cause)}`, true));
            }
            if (args) {
              const tool = await runAgentTool(workspace, toolCall.name, args);
              ok = !tool.isError;
              if (toolCall.name === 'apply_changes') {
                if (tool.isError) metrics.validationFailures += 1;
                else lastApplyOk = true;
              }
              if (tool.diagnostics)
                await emit({ type: 'diagnostics.updated', diagnostics: tool.diagnostics });
              if (tool.accepted) {
                generation.workspaceSequence = tool.accepted.sequence;
                await emit({
                  type: 'preview.updated',
                  workspaceSequence: tool.accepted.sequence,
                  previewRevision: tool.accepted.hash,
                  changedPaths: tool.accepted.changedPaths,
                });
              }
              messages.push(result(tool.text, tool.isError, tool.images));
            }
          }
          await emit({ type: 'tool.completed', toolCallId: toolCall.id, ok });
        }
        if (strategy === 'single-shot') {
          // One response, no repair: the change is the result (benchmark strategy A).
          outcome = lastApplyOk
            ? { kind: 'done' }
            : {
                kind: 'failed',
                code: 'invalid-design',
                message: 'The single-shot change did not pass validation',
              };
          break;
        }
        // Keep the stored record current for readers in other processes.
        await store.update({
          ...((await store.get(id)) ?? generation),
          usage: generation.usage,
          metrics,
          workspaceSequence: generation.workspaceSequence,
        });
        if (exhausted) outcome = budget('tool call');
      }
    } catch (cause) {
      outcome = { kind: 'failed', code: 'internal', message: safe(cause) };
    } finally {
      clearInterval(poll);
      await flushText();
    }
    return release(generation, outcome ?? { kind: 'done' });
  };

  /** Runs a generation in this process, cancellable from here through `running`. */
  const launch = (
    generation: Generation,
    model: AgentModel,
    start: { state: WorkspaceState; content: AgentWorkspace['content']; currentRoute: string },
  ): Promise<Generation> => {
    const controller = new AbortController();
    const done = run(generation, model, start, controller).finally(() =>
      running.delete(generation.id),
    );
    running.set(generation.id, { controller, done });
    return done;
  };

  const service: GenerationService = {
    async start({ previewSessionId, userId, prompt, discard }) {
      const trimmed = prompt.trim();
      const session = await preview.get(previewSessionId, userId);
      const model = options.model(session.blogId);
      const generation: Generation = {
        id: randomUUID(),
        blogId: session.blogId,
        ownerId: userId,
        previewSessionId,
        contentSnapshotId: session.contentSnapshotId,
        baseDesignRevisionId: session.baseDesignRevisionId,
        provider: model.provider,
        model: model.id,
        prompt: trimmed,
        engineVersion: ENGINE_VERSION,
        status: 'queued',
        createdAt: now().toISOString(),
        finishedAt: null,
        designRevisionId: null,
        error: null,
        recoverable: false,
        acceptedRevisionId: null,
        workspaceSequence: null,
        usage: { modelCalls: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 },
        strategy,
        metrics: {
          firstActivityMs: null,
          firstPreviewMs: null,
          durationMs: null,
          validationFailures: 0,
          inspections: 0,
          inspectionMs: 0,
          screenshots: 0,
          lastInspectionErrors: null,
        },
        executions: 0,
      };
      if (!(await store.create(generation)))
        throw new GenerationError('busy', 'Another design generation is running for this blog');
      let begun;
      try {
        begun = await preview.beginGeneration(previewSessionId, userId, generation.id, { discard });
      } catch (cause) {
        await store.remove(generation.id);
        throw cause;
      }
      const started: Generation = {
        ...generation,
        status: 'running',
        baseDesignRevisionId: begun.session.baseDesignRevisionId,
      };
      await store.update(started);
      await store.append(started.id, { type: 'session.started', sessionId: started.id });
      if (options.schedule) {
        try {
          await options.schedule(started);
        } catch (cause) {
          await release(started, {
            kind: 'failed',
            code: 'internal',
            message: `The generation could not be scheduled: ${safe(cause)}`,
          });
          throw cause;
        }
        return started;
      }
      const executing: Generation = { ...started, executions: 1 };
      await store.update(executing);
      void launch(executing, model, {
        state: begun.state,
        content: begun.content,
        currentRoute: begun.session.currentRoute,
      });
      return executing;
    },

    async execute(id) {
      const local = running.get(id);
      if (local) return local.done;
      const generation = await store.get(id);
      if (!generation) throw new GenerationError('not-found', 'No such generation');
      if (isTerminal(generation.status)) return generation;
      if (generation.executions > 0)
        return release(generation, {
          kind: 'failed',
          code: 'interrupted',
          message: 'The generation stopped before it finished',
        });
      const marked: Generation = { ...generation, executions: 1 };
      await store.update(marked);
      if (await store.cancelRequested(id)) return release(marked, { kind: 'cancelled' });
      let resumed;
      try {
        resumed = await preview.resumeGeneration(marked.previewSessionId, id);
      } catch (cause) {
        return finish(marked, {
          status: 'failed',
          code: 'internal',
          message: safe(cause),
          recoverable: false,
        });
      }
      return launch(marked, options.model(marked.blogId), {
        state: resumed.state,
        content: resumed.content,
        currentRoute: resumed.session.currentRoute,
      });
    },

    get: owned,

    async cancel(id, userId) {
      const generation = await owned(id, userId);
      if (isTerminal(generation.status)) return generation;
      await store.requestCancel(id);
      const local = running.get(id);
      if (local) {
        local.controller.abort(new DOMException('Cancelled by the writer', 'AbortError'));
        return local.done;
      }
      return (await store.get(id)) ?? generation;
    },

    async accept(id, userId) {
      const generation = await owned(id, userId);
      if (
        !isTerminal(generation.status) ||
        generation.status === 'completed' ||
        !generation.recoverable
      )
        throw new GenerationError(
          'not-recoverable',
          'There is no unaccepted design from this generation',
        );
      const session = await preview.get(generation.previewSessionId, userId);
      const { revision } = await preview.save(generation.previewSessionId, userId, {
        expectedSequence: session.sequence,
        source: 'ai',
        prompt: generation.prompt,
        checkContent: true,
      });
      const accepted: Generation = {
        ...generation,
        recoverable: false,
        acceptedRevisionId: revision.id,
      };
      await store.update(accepted);
      return accepted;
    },

    async finished(id) {
      const local = running.get(id);
      return local ? local.done : store.get(id);
    },

    async recoverInterrupted() {
      let count = 0;
      for (const generation of await store.unfinished()) {
        if (running.has(generation.id)) continue;
        count += 1;
        await release(generation, {
          kind: 'failed',
          code: 'interrupted',
          message: 'The generation stopped before it finished',
        });
      }
      return count;
    },

    prune() {
      return store.prune(new Date(now().getTime() - retention).toISOString());
    },
  };
  return service;
}

/** Generations in memory, for one process: development and tests. */
export function createMemoryGenerationStore(options: { maxEvents?: number } = {}): GenerationStore {
  const maxEvents = options.maxEvents ?? 5_000;
  const generations = new Map<string, Generation>();
  const logs = new Map<string, { events: GenerationEvent[]; last: number }>();
  const cancelled = new Set<string>();
  const listeners = new Map<string, Set<() => void>>();
  const notify = (id: string) => {
    for (const listener of listeners.get(id) ?? []) listener();
  };
  return {
    create(generation) {
      const busy = [...generations.values()].some(
        (item) => item.blogId === generation.blogId && !isTerminal(item.status),
      );
      if (busy) return Promise.resolve(false);
      generations.set(generation.id, structuredClone(generation));
      logs.set(generation.id, { events: [], last: 0 });
      return Promise.resolve(true);
    },
    get: (id) => Promise.resolve(structuredClone(generations.get(id) ?? null)),
    update(generation) {
      const stored = generations.get(generation.id);
      // A stale copy of a running generation never takes an ended one back to running.
      if (stored && (isTerminal(generation.status) || !isTerminal(stored.status)))
        generations.set(generation.id, structuredClone(generation));
      return Promise.resolve();
    },
    remove(id) {
      generations.delete(id);
      logs.delete(id);
      cancelled.delete(id);
      return Promise.resolve();
    },
    unfinished: () =>
      Promise.resolve(
        [...generations.values()]
          .filter((item) => !isTerminal(item.status))
          .map((item) => structuredClone(item)),
      ),
    append(id, body) {
      const log = logs.get(id);
      if (!log) return Promise.reject(new Error(`No generation ${id}`));
      const generation = generations.get(id);
      if (generation && isTerminal(generation.status) && !isTerminalEvent(body as GenerationEvent))
        return Promise.reject(new GenerationEndedError(id));
      log.last += 1;
      const event = { ...body, seq: log.last } as GenerationEvent;
      log.events.push(event);
      if (log.events.length > maxEvents) log.events.splice(0, log.events.length - maxEvents);
      notify(id);
      return Promise.resolve(structuredClone(event));
    },
    events(id, afterSeq, limit) {
      const log = logs.get(id);
      if (!log) return Promise.resolve({ events: [], firstSeq: null });
      return Promise.resolve({
        events: structuredClone(log.events.filter((event) => event.seq > afterSeq).slice(0, limit)),
        firstSeq: log.events[0]?.seq ?? null,
      });
    },
    wait(id, afterSeq, { signal, timeoutMs }) {
      const log = logs.get(id);
      if (!log || log.last > afterSeq || signal?.aborted) return Promise.resolve();
      return new Promise((resolve) => {
        const set = listeners.get(id) ?? new Set();
        listeners.set(id, set);
        const done = () => {
          clearTimeout(timer);
          set.delete(done);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        set.add(done);
        signal?.addEventListener('abort', done, { once: true });
      });
    },
    requestCancel(id) {
      cancelled.add(id);
      return Promise.resolve();
    },
    cancelRequested: (id) => Promise.resolve(cancelled.has(id)),
    prune(before) {
      let removed = 0;
      for (const [id, generation] of generations)
        if (generation.finishedAt && generation.finishedAt < before) {
          generations.delete(id);
          logs.delete(id);
          cancelled.delete(id);
          removed += 1;
        }
      return Promise.resolve(removed);
    },
  };
}
