# V3 Phase 5 report: AI generation and streaming

Phase 5 adds the design agent: a writer describes a design in natural language, and an agent
edits the design workspace with the same transactions as the source editor. The preview
updates after every accepted change, while the agent is still working. It did not touch
production data or deployment, and it made no call to a real model (see "Not done").

Decisions: ADR-022 and ADR-023 in [decisions.md](./decisions.md).

## What was built

- **Core** (`packages/core/src/adapters/ai/`): the existing pi-ai provider chain now exports
  `resolveAiModel` (provider and model from the catalog) and `aiRequest` (request options and
  error metadata, including the opencode settings). `PiAiProvider` uses them too, so the agent
  and the V2 generator resolve providers the same way.
- **Engine** (`packages/engine/src/agent/`):
  - `docs.ts`: the design-language guide and component catalog for the agent. They are
    generated from the validators' own allowlists (Liquid tags and filters, HTML elements and
    attributes, CSS at-rules and functions, limits, components).
  - `profile.ts`: a content profile (posts, tags, title lengths, share of posts with code,
    math, images, tables, CJK text, sample routes) and a route's exact template variables.
  - `tools.ts`: seven domain tools (TypeBox schemas, validated with pi-ai's `validateToolCall`)
    with an activity title per call, such as "Updating styles/theme.css".
  - `prompt.ts`: the system prompt, the first user message (the request, the current route,
    the workspace sequence and, up to 64 KiB, the whole workspace) and the budgets.
  - `generation.ts`: the generation service (start, get, cancel, accept, finished,
    recoverInterrupted, prune), the event log port and its memory adapter.
  - `preview/session.ts`: the generation hold, `discard`, and `beginGeneration`,
    `applyGeneration`, `validateGeneration` and `endGeneration` for the service.
  - `@vibelog/engine/testing`: `scriptedAgentModel` (pi-ai's faux provider) and a scripted
    editorial redesign, for tests, the browser test and the local Studio.
- **Studio** (`packages/studio`):
  - API: `POST /api/sessions/:id/generations` (202), `GET /api/generations/:id`, the SSE stream
    `GET /api/generations/:id/events`, `POST …/cancel`, `POST …/accept` and
    `POST /api/sessions/:id/discard`.
  - The AI panel: prompt, activity list, the agent's text, Cancel, and Keep or Discard after a
    stopped run. The editor and the revision buttons are locked during a run.
  - The local host uses the scripted model. `VIBELOG_AI_PROVIDER` and `VIBELOG_AI_MODEL` select
    a real provider instead.

## Checklist

| Item | Result | Evidence |
| --- | --- | --- |
| Existing AI provider adapter | Reused through `resolveAiModel` and `aiRequest`; core's tests unchanged and passing | `core` tests |
| Agent system prompt | Workflow (small valid change first, group dependent files, repair from diagnostics), rules (focused vs redesign, required components, readability, blog language), budgets | `engine/tests/agent.test.ts` |
| Template and component documentation | Generated from the enforced allowlists; tests check that `raw` is not offered and that the tool names match | `engine/tests/agent.test.ts` |
| Read tools | `list_files`, `read_file`, `get_content_profile`, `get_route_context`, `get_component_catalog` | `engine/tests/agent.test.ts` |
| Workspace mutation tool | `apply_changes`: one transaction (write, replace, delete) with `expectedSequence`; rejected calls return diagnostics and change nothing | engine tests: tool test, "repairs" test |
| Validation tool | `validate`: workspace checks, compile and one render per route kind (`checkDesign`) | engine tool test |
| Generation session | Pinned inputs, one active run per blog, hold on the preview session, budgets | engine generation tests |
| SSE events | Spec event types, plus `title` (tool.started), `ok` (tool.completed), `changedPaths` (preview.updated), `changed` (session.completed) and `code`/`recoverable` (failed, cancelled) | `studio/tests/generation.test.ts` |
| Cancellation and reconnection | Cancel is its own request (store flag and abort). Streams resume after `Last-Event-ID` or `?after=`. A `reset` event replaces dropped events. Keep-alive comments. Exactly one terminal event, also when a run is recovered while still running. | engine and studio tests |
| Atomic draft commit | Revision saved, then a compare-and-swap on the draft; a changed draft or content snapshot fails without overwriting | engine: "draft changed", "content changed" |
| Generation recovery | Stopped runs keep their last valid design as unsaved edits to accept or discard. Interrupted runs are marked failed and released. | engine: cancel/accept, budget/discard, restart tests |
| Partial and full redesign | Partial: one replace in `theme.css`, everything else unchanged. Full: palette first, then a new home template and styles. | engine tests; browser test |

**Exit criterion**: "A single natural-language generation session can progressively update the
visual preview."

Met with the scripted model. In the browser, one request ("Redesign it as an editorial
journal") changed the preview twice before the run completed:

1. The palette and serif type appeared while the run was still `running`, the editor was locked,
   and Save and Undo were disabled.
2. The editorial front page (masthead and lead story) followed.

The run then committed one `ai` revision with the prompt. A real model must still show that it
follows the "small valid change first" instruction (see "Not done").

## Tests

- Engine: 18 tests in `tests/agent.test.ts`; the engine suite has 149 tests, all passing.
- Studio: 7 tests in `tests/generation.test.ts`: streaming to the end, resumption, reset,
  live stream with keep-alive and cancel, discard, `busy` and `generation-running`, ownership
  and validation. The Studio has 23 tests in all, all passing.
- Browser (`pnpm --filter @vibelog/studio smoke`), all 15 checks passed. The two new ones:
  - "A stopped AI run keeps its last valid design to keep or discard": the palette shows, Cancel,
    Keep and Discard appear, Discard restores the saved design.
  - "An AI redesign updates the preview step by step, then saves it": two preview updates, the
    first while running; each activity listed once; the history shows the `ai` revision.
- A screenshot review found that the panel replayed the event stream once (the session's
  `generationId` re-triggered the "attach after reload" path). It was fixed, and the browser test
  now checks that each step is listed once.

All model output in these tests is scripted with pi-ai's faux provider, as the spec requires for
ordinary tests.

## Not done

- **No real model was called.** That needs a provider API key and approval to spend it.
  Unmeasured:
  - prompt quality;
  - whether a real model makes a small valid change first;
  - time to first activity and first visual update;
  - tokens per generation;
  - budget fit.

  `VIBELOG_AI_PROVIDER` and `VIBELOG_AI_MODEL` run the local Studio against a real provider for
  that test.
- **The Strategy A/B/C benchmark (spec §27) was not run**, for the same reason. No numbers are
  reported.
- **Database adapters and the worker**: the generation store and the preview session store are
  in memory. Database tables and running generations in a worker (Cloud Tasks), with a run
  owner and heartbeat for recovery across instances, are Phase 7.
- **`file.delta`** is not produced (ADR-022). Later superseded: ADR-030 streams it.
- **Browser inspection** and its budgets (screenshots, inspection-and-repair cycles) are
  Phase 6.
- **Prompt-injection hardening**: post content reaches the agent only through
  `get_content_profile` and `get_route_context`, as data. Every change still has to pass the
  same validators, so a manipulated agent can only produce a design that passes them. A
  dedicated red-team test with a real model is still to do.

## Recommendations for Phase 6

- Run a few real-model generations first, to set the budgets and see where browser feedback
  would help most.
- Add inspection as one more tool (`inspect_preview`) with its own budget, on the same preview
  URLs the writer sees.
