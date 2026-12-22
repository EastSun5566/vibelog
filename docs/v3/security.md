# Security: requirements, controls and tests

This maps each security rule to the code that implements it and the tests that check it. It
records what the tests show, not a security guarantee: **Vibelog has not had an independent
security review**, and nothing here claims the render sandbox is complete.

Two suites run the mandatory categories in one place:

- `packages/core/tests/security-regression.test.ts`: design files and imported content
  through the process-isolated renderer, with the output parsed as a browser parses it.
- `packages/app/tests/security.integration.test.ts`: two writers on one app and database
  (cross-tenant access, unauthorized generation and publish, outbound requests).

Narrower cases sit next to their modules (`templates`, `css`, `render`, `isolation`,
`preview` tests in core; `v3-web`, `auth`, `request-limits` in the app).

## Mandatory regression categories

| Category                           | What is attacked                                                                                                                                                                                                                                     | Where it is stopped                                                                                                                                                                                  | Tests                                                                                                                                                                             |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| XSS                                | Hostile site, author, post and tag fields on every route kind; values in attribute contexts; a value used as a URL                                                                                                                                   | Liquid escapes every output (`templates/liquid.ts`); final markup check (`security/html.ts`); JSON-LD escapes `<`                                                                                    | core "XSS"; `templates.test.ts` "escapes every output"                                                                                                                            |
| Template prototype access          | `constructor`, `__proto__`, `toString`, bracket and assigned keys, globals                                                                                                                                                                           | Own-property-only resolution, strict variables and filters                                                                                                                                           | core "template prototype access" (15 vectors)                                                                                                                                     |
| Template recursion                 | Self, mutual, deep and layout recursion                                                                                                                                                                                                              | Static partial graph checked before rendering (`template.recursive-partial`, `template.too-deep`)                                                                                                    | core "template recursion"; `templates.test.ts`                                                                                                                                    |
| Template path traversal            | `..`, absolute, backslash, encoded, NUL, hidden, wrong extension, too deep or long; partials outside `templates/`                                                                                                                                    | `checkWorkspacePath`; partials resolve inside the workspace only                                                                                                                                     | core "template path traversal" (21 vectors)                                                                                                                                       |
| CSS network exfiltration           | `url()` in every property that loads, escaped `url`, `image-set`, `cross-fade`, `element`, `src`, `attr(… url)`, custom properties, `@import` (also escaped), `@font-face`, `@property`, `@document`, `@namespace`, `@container style()`, `behavior` | CSS AST allowlist (`security/css.ts`); the same policy for `style` attributes; CSP `default-src 'none'`, `style-src 'self'`, `font-src 'self'`                                                       | core "CSS network exfiltration" (28); `css.test.ts`                                                                                                                               |
| Malicious URL schemes              | `javascript:` with case, entities, tabs, `&colon;`; `vbscript:`, `data:`, `file:`, `blob:`; protocol-relative and backslash hosts; `srcset`, `ping`, `poster`, `formaction`, `xlink:href`                                                            | `isAllowedDesignHref`, `isSitePath`, attribute allowlist                                                                                                                                             | core "malicious URL schemes" (18)                                                                                                                                                 |
| Malicious Markdown                 | Raw HTML (`script`, `img onerror`, `iframe`, `style`, `form`, `meta`, `svg`, `base`), dangerous links and images in every Markdown form, footnotes, code, KaTeX `\href`, Mermaid labels and `click` links                                            | Raw HTML is escaped and dangerous URLs become `about:blank#blocked` in the shared pipeline; Mermaid diagrams are static SVG, cleaned to a diagram allowlist, and the page check accepts no other SVG | core "malicious Markdown" (23); render "diagrams in a page" (2)                                                                                                                   |
| Component spoofing                 | Attributes on components, children in components, `pagefind-config`, `link`, `script`, `data-vibe-*`, `data-pagefind-*`, unknown `vibe-*` and custom elements; components written in a note                                                          | Component and attribute allowlist; reserved attributes; note HTML is escaped                                                                                                                         | core "component spoofing"                                                                                                                                                         |
| Resource exhaustion                | Oversized and overcrowded workspaces, too many changes, runaway loops, 5,000-deep markup, notes nested thousands of levels deep (in the import and in the sync before it), stuck and memory-hungry render processes                                  | Workspace limits; render processes with 2 s and 128 MiB limits that the pool kills; `html.too-deep`; Markdown structure limits (`content/limits.ts`), used by the sync and the importer              | core "resource exhaustion", "resource exhaustion in imported notes"; `isolation.test.ts`; `sanitize`, `source-description`; app "a large blog"                                    |
| SSRF                               | Article images pointing at metadata and private addresses; HackMD names that try to change host or path                                                                                                                                              | No server-side fetch of content or design URLs; only the configured HackMD origin is fetched, with a checked name                                                                                    | core "SSRF"; app "outbound requests"                                                                                                                                              |
| Cross-tenant preview access        | Another writer's Studio session, its preview URL, tampered or closed capability URLs, the URL on another host                                                                                                                                        | Studio checks the writer's blogs and session owner; preview capability tokens; preview served on the preview host only                                                                               | app "keeps one writer out of…", "serves previews only to holders…"                                                                                                                |
| Unauthorized generation or publish | Another writer's session, generation, release; no session; another origin; missing or another writer's CSRF token                                                                                                                                    | Session auth, owner checks, Origin and CSRF checks                                                                                                                                                   | app "keeps one writer out of…", "refuses Studio work without…", "lets a writer publish and restore only…"; agent grant without publishing permission → 403 in `e2e/smoke.spec.ts` |

## Found and fixed

- **Deeply nested design markup crashed the validator.** A template producing 5,000 nested
  elements overflowed the stack in the recursive markup check, so the render failed with an
  internal error rather than a diagnostic. The depth is now checked first, without recursion,
  and reported as `html.too-deep` (limit 256).
- **Pathological notes could stall or fail a sync.** Nested lists take superlinear time in the
  Markdown parser (400 levels: 1.4 s, 800: 7.9 s, measured on this machine), and about 3,000
  nested quotes or a run of 5,000 `*` overflow the stack. Import runs in the worker process with
  no time limit, so one note could hold the worker for minutes or fail the whole blog's sync.
  Notes nested more than 64 levels deep, or with a run of more than 512 identical formatting
  characters, are now imported as escaped text (`<pre class="vibe-unformatted">`), as is any
  note that still overflows the stack. Fenced code does not count towards the depth.
- **The same notes still stalled the app's sync before the importer saw them** (found by the
  1,000-post test in `packages/app/tests/large-blog.integration.test.ts`). Core's HackMD adapter
  sanitizes each note and the sync derives each post's description, and both parsed the whole
  note: 400 nested list levels took 1.1 s there, 2,000 levels more than five minutes. The limits
  live in `packages/core/src/content/limits.ts`, shared by the importer and the content snapshot.
  A note past them gets its title as description. Without a parse, the sanitizer cannot tell code
  from text, so it escapes every `<` and blocks every dangerous link in the note, code included.
- **The first limits missed nesting written on one line** (found in the PR review). The depth
  estimate counted only a line's leading indentation and quote markers, so `- - - … x` (each
  marker opens a list) and `> - > - … x` read as one or two levels, and runs of alternating
  delimiters (`*_*_…`, `[a [a …`) read as runs of one. A 16 KB note of the first kind blocked
  core's sanitizer for 12 s and then overflowed the stack; a 32 KB note of alternating emphasis
  took 11.5 s, and the time grows with the square of the size. The estimate now counts every
  quote and list marker on a line (a thematic break such as `- - -` excepted) and indentation
  inside quotes, and also limits the formatting characters in one paragraph, list item, heading
  or table row to 4,096, outside fenced code.

## Controls

- **Reference pictures** (ADR-043): a screenshot given to the Style panel is decoded in the
  writer's browser and never uploaded; `createImageBitmap` runs no scripts and SVG is refused. No
  web address is taken, so the rule above holds: the server fetches nothing a user names.
- **Template security**: `packages/core/src/templates/liquid.ts` (strict variables and
  filters, own properties, tag and filter allowlist, no `raw`/`include`/`layout`, static
  `render` paths, cycle and depth checks, loop and output limits); design work runs in render
  processes (`renderer/process-pool.ts`) under Node's permission model, with no file access
  outside the package's code, no network, child processes, environment or code from strings.
- **HTML security**: parse5 parse, then the allowlist in `security/html.ts`; the finished
  document is checked again (`security/document.ts`), and releases once more as written
  (`publisher/release.ts`).
- **CSS security**: css-tree AST checks in `security/css.ts`; the Studio page and the preview
  are different origins, so design CSS cannot reach the editor UI.
- **Asset policy**: designs reference site paths only; no external images, fonts or imports;
  there is no asset proxy, so no URL fetching. Article images are kept as the writer wrote
  them and loaded by readers' browsers (CSP `img-src 'self' https: data:`).
- **Preview isolation**: preview origin, `frame-ancestors` limited to the app origin, capability
  URLs, host-only session cookies (checked in the app suite), the platform's runtime script only.

## Known gaps

- No independent security review.
- The render sandbox is Node's permission model in a child process, not an OS-level sandbox
  (no seccomp, user namespace or separate container).
- Content import has structural limits but no wall-clock limit: it runs in the worker process.
  Moving it into a bounded process would cover parser costs the limits do not anticipate.
- Preview capability URLs are bearer URLs: whoever holds one can view that preview until the
  session closes or expires.
- Designs may link to any `https:` or `mailto:` address; such links load nothing until clicked.
- Self-hosting options (ADR-033) trade isolation for simplicity: `EMAIL_PROVIDER=log` lets
  anyone who can read the log sign in as any address, and the all-in-one image runs
  PostgreSQL, web and worker as one user in one container.
