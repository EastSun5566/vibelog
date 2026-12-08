# V3 Phase 1 report: content and design foundation

Phase 1 makes content and design independent, versioned artifacts. Phase 2 was done first,
because the renderer it builds is what checks a design edit; this report closes Phase 1. It did
not touch production data or deployment. The one migration was tested only on a local,
throwaway PostgreSQL.

Decisions: ADR-014, ADR-015 and ADR-016 in [decisions.md](./decisions.md).

## Checklist

| Item | Result | Evidence |
| --- | --- | --- |
| Immutable content snapshots | Hash-identified snapshots, stored as a manifest plus hashed post bodies and verified on read | `tests/storage.test.ts` |
| Preserve Markdown rendering quality | Golden V2 comparison unchanged; a cached re-import gives the identical snapshot | `tests/content.test.ts`, `tests/storage.test.ts` |
| Design workspace and manifest validation | From Phase 0: paths, limits, manifest, referenced files | `tests/render.test.ts` |
| Virtual file operations | `listWorkspaceFiles`, `readWorkspaceFile`, `applyWorkspaceChanges` (write, unique replace, delete) | `tests/transaction.test.ts` |
| Workspace transactions | `applyTransaction`: expected sequence, temporary copy, every check, one render per route kind, last good state kept | `tests/transaction.test.ts` |
| Design revision model | Immutable revisions over content-addressed workspaces; `DesignStore` port and memory store; database tables with the same rules | `tests/revisions.test.ts`, `packages/app/tests/v3-schema.integration.test.ts` |
| Default design | From Phase 0 | `defaults/default` |

Exit criterion: content and design are independent, versioned artifacts. A content snapshot is
identified by its hash and never changes. A design revision is an immutable row pointing at its
parent and at content-addressed files. Neither refers to the other; only a release names both,
together with the engine version.

## Database (migration `0008_v3_content_and_design`)

- New tables:
  - `design_workspaces`
  - `design_revisions_v3`
  - `content_snapshots`
  - `blog_v3_state`
- Three nullable columns on `published_releases`.
- `artifacts.kind` also allows `content`. No V2 column changes.
- The database enforces that a revision's parent, a blog's current snapshot and draft, and a
  release's snapshot and design all belong to the same blog. A release names all three V3
  references or none. Deleting a blog removes its V3 rows. Tested in
  `packages/app/tests/v3-schema.integration.test.ts`.
- With the migration applied to a fresh database, all app tests pass: 358 passed, 2 skipped,
  and the S3 file skipped for want of an endpoint.

## Performance

One run on a 4-core Xeon VM, from `docs/benchmarks.md` (`pnpm --filter @vibelog/engine benchmark`):

| Posts | Full content import | Re-import, one post changed |
| ---: | ---: | ---: |
| 10 | 208 ms | 8 ms |
| 100 | 555 ms | 19 ms |
| 1,000 | 3,589 ms | 141 ms |

The re-import still reads every post, builds text and headings, and hashes the snapshot. Only
the changed post goes through the Markdown pipeline.

## Known gaps

- **Postgres and S3 adapters are not written** (ADR-015). The engine's ports and the tables are
  ready; wiring them needs the app to build the engine, which is Phase 7.
- **Orphaned workspaces**: `design_workspaces` rows are shared by hash and are not deleted with
  a blog. They need a periodic cleanup of rows that no revision references.
- **`MARKDOWN_PIPELINE_VERSION` is manual** (ADR-016).
- **Pages** (`page` routes, `pages` in the snapshot) are still out of scope: HackMD provides no
  page source (Phase 0 plan).
- **Revision immutability** is enforced by the code, not by a database trigger.
