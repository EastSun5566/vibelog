import type { AppSession } from './auth.js';
import type { BlogDesignSpecV2, PresentationSpec } from '@vibelog/core';
import type {
  BlogRecord,
  DesignRevisionRecord,
  OperationRecord,
  PublishedReleaseRecord,
  SyncedPostSummary,
} from './database.js';
import { blogStateVersion, canRecoverInitialSync } from './database.js';
import { syncOperationIntent } from './blog-sync.js';
import { operationLabel, operationMessage, operationProgress } from './operation-status.js';
import { editorUrlWithPreviewPath } from './preview-path.js';
import { DESIGN_PRESETS } from './design-presets.js';
import { calculatePublicationDiff } from './publication-diff.js';
import { PRESENTATION_OPTIONS, THEME_PALETTES, themeControlValues } from './theme-studio.js';

export interface AnalyticsDocumentConfig {
  measurementId: string;
  nonce: string;
}
export type DeletionError = 'busy' | 'cleanup' | 'confirmation';

export function document(
  title: string,
  content: unknown,
  session?: AppSession,
  editor = false,
  analytics?: AnalyticsDocumentConfig,
  head: { robots?: string; refreshSeconds?: number } = {},
) {
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        {head.robots ? <meta name="robots" content={head.robots} /> : null}
        {head.refreshSeconds ? (
          <meta http-equiv="refresh" content={String(head.refreshSeconds)} />
        ) : null}
        <meta
          name="description"
          content="Publish your HackMD articles as a searchable blog with AI-designed styles, RSS, a sitemap, and llms.txt."
        />
        <title>{title} · VibeLog</title>
        <link rel="icon" type="image/svg+xml" href="/assets/logo.svg" />
        <link
          rel="preload"
          href="/assets/fonts/newsreader-latin-wght-normal.woff2"
          as="font"
          type="font/woff2"
          crossorigin="anonymous"
        />
        <link rel="stylesheet" href="/assets/app.css" />
      </head>
      <body>
        <a class="app-skip-link" href="#main-content">
          Skip to content
        </a>
        <div class="app-shell">
          <header class="app-header">
            <a class="app-brand" href={session ? '/editor' : '/'}>
              <img src="/assets/logo.svg" width="28" height="28" alt="" aria-hidden="true" />
              <span>VibeLog</span>
            </a>
            <nav class="account-nav" aria-label={session ? 'Account' : 'Site'}>
              <a class="btn" data-variant="ghost" data-size="compact" href="/guide">
                Guide
              </a>
              <a
                class="btn github-link"
                data-variant="ghost"
                data-size="compact"
                href="https://github.com/EastSun5566/vibelog"
                target="_blank"
                rel="noreferrer"
                aria-label="VibeLog source code on GitHub"
                title="VibeLog is open source on GitHub"
              >
                <svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true">
                  <path
                    fill="currentColor"
                    d="M8 0C3.58 0 0 3.64 0 8.13c0 3.59 2.29 6.64 5.47 7.71.4.08.55-.18.55-.39 0-.19-.01-.83-.01-1.5-2.01.38-2.53-.5-2.69-.96-.09-.24-.48-.97-.82-1.16-.28-.15-.68-.53-.01-.54.63-.01 1.08.59 1.23.83.72 1.23 1.87.88 2.33.67.07-.53.28-.88.51-1.08-1.78-.21-3.64-.91-3.64-4.02 0-.89.31-1.62.82-2.19-.08-.21-.36-1.04.08-2.16 0 0 .67-.22 2.2.84A7.45 7.45 0 0 1 8 3.91c.68 0 1.36.09 2 .27 1.53-1.06 2.2-.84 2.2-.84.44 1.12.16 1.95.08 2.16.51.57.82 1.3.82 2.19 0 3.12-1.87 3.81-3.65 4.02.29.25.54.74.54 1.5 0 1.08-.01 1.95-.01 2.22 0 .22.15.47.55.39A8.14 8.14 0 0 0 16 8.13C16 3.64 12.42 0 8 0Z"
                  />
                </svg>
              </a>
              {session ? (
                <>
                  <a class="btn" data-variant="ghost" data-size="compact" href="/account/agents">
                    Agent access
                  </a>
                  <form method="post" action="/auth/logout">
                    <input type="hidden" name="csrfToken" value={session.csrfToken} />
                    <button class="btn" data-variant="outline" data-size="compact" type="submit">
                      Sign out
                    </button>
                  </form>
                </>
              ) : (
                <a class="btn" data-variant="outline" data-size="compact" href="/auth/login">
                  Sign in
                </a>
              )}
            </nav>
          </header>
          <main class="app-main" id="main-content" tabindex={-1}>
            {content}
          </main>
        </div>
        {editor ? (
          <script type="module" src="/assets/client.js" nonce={analytics?.nonce}></script>
        ) : null}
        {analytics ? (
          <>
            <aside
              class="analytics-consent card"
              role="region"
              aria-labelledby="analytics-consent-title"
              data-analytics-consent
              hidden
            >
              <section>
                <strong id="analytics-consent-title">Allow Google Analytics?</strong>
              </section>
              <footer>
                <button class="btn" data-variant="ghost" type="button" data-analytics-deny>
                  No thanks
                </button>
                <button class="btn" type="button" data-analytics-allow>
                  Allow
                </button>
              </footer>
            </aside>
            <button class="analytics-settings" type="button" data-analytics-settings hidden>
              Analytics settings
            </button>
            <script
              type="module"
              src="/assets/analytics.js"
              nonce={analytics.nonce}
              data-analytics-loader
              data-measurement-id={analytics.measurementId}
            ></script>
          </>
        ) : null}
      </body>
    </html>
  );
}

export function agentPromptEntry(prompt: string, placement: 'guide' | 'editor' | 'page') {
  const content = (
    <>
      <div class="prompt-block">
        <div class="prompt-block-bar">
          <label for="agent-prompt">Agent prompt</label>
          <button class="btn" data-size="compact" type="button" data-copy-agent-prompt>
            Copy<span class="visually-hidden"> agent prompt</span>
          </button>
        </div>
        <textarea id="agent-prompt" readonly rows={5} spellcheck={false}>
          {prompt}
        </textarea>
      </div>
      <div class="agent-prompt-footer">
        <output data-agent-copy-status aria-live="polite"></output>
        {placement === 'guide' ? (
          <a class="btn" data-variant="ghost" data-size="compact" href="/auth/login">
            Use the editor
          </a>
        ) : null}
      </div>
    </>
  );
  return placement === 'editor' ? (
    <details
      class="agent-prompt"
      data-agent-prompt
      data-disclosure-key="agent"
      data-tab-panel="content"
    >
      <summary>Continue with your agent</summary>
      <div class="agent-prompt-body">{content}</div>
    </details>
  ) : (
    <section
      class={`agent-prompt ${placement === 'guide' ? 'agent-prompt-primary' : 'agent-prompt-body'}`}
      data-agent-prompt
    >
      {content}
    </section>
  );
}

export function landingPage(appHostname: string, analytics?: AnalyticsDocumentConfig) {
  return document(
    'Publish your HackMD as a blog',
    <section class="landing">
      <header class="landing-hero">
        <h1>
          Keep writing in HackMD.
          <br />
          <em>Publish a real blog.</em>
        </h1>
        <p class="landing-swap">
          Go to <code>hackmd.io/@you</code>, change <code>hackmd.io</code> to{' '}
          <code>{appHostname}</code>, and see the magic.
        </p>
      </header>
    </section>,
    undefined,
    false,
    analytics,
  );
}

export function loginPage(
  input: {
    deleted?: boolean;
    github: boolean;
    google: boolean;
    message?: string;
    sent?: boolean;
    returnTo?: string;
  },
  analytics?: AnalyticsDocumentConfig,
) {
  const agentLogin = /^\/agent\/authorize\?code=[A-F0-9]{10}$/u.test(input.returnTo ?? '');
  if (input.sent)
    return document(
      'Check your email',
      <section class="auth-shell card">
        <header>
          <h1>Check your email</h1>
        </header>
        <section class="stack">
          <div class="alert" role="status">
            <section>The sign-in link expires in 10 minutes.</section>
          </div>
          {agentLogin ? (
            <p class="muted">
              Open the link to sign in, then approve your agent’s draft access. You can close this
              tab.
            </p>
          ) : null}
          <a
            href={
              input.returnTo
                ? `/auth/login?returnTo=${encodeURIComponent(input.returnTo)}`
                : '/auth/login'
            }
          >
            Use a different email
          </a>
        </section>
      </section>,
      undefined,
      false,
      analytics,
    );
  return document(
    'Sign in',
    <section class="auth-shell card">
      <header>
        <h1>Sign in to VibeLog</h1>
        {agentLogin ? (
          <p>Sign in first, then approve your agent’s access to your private draft.</p>
        ) : null}
      </header>
      <section class="stack">
        {input.deleted ? (
          <div class="alert" role="status">
            <section>Your VibeLog account was deleted.</section>
          </div>
        ) : null}
        {input.message ? (
          <div class="alert" data-variant="destructive" role="alert">
            <section>{input.message}</section>
          </div>
        ) : null}
        {input.github ? (
          <form method="post" action="/auth/oauth/github">
            <input type="hidden" name="returnTo" value={input.returnTo} />
            <button class="btn" data-variant="outline" type="submit">
              Continue with GitHub
            </button>
          </form>
        ) : null}
        {input.google ? (
          <form method="post" action="/auth/oauth/google">
            <input type="hidden" name="returnTo" value={input.returnTo} />
            <button class="btn" data-variant="outline" type="submit">
              Continue with Google
            </button>
          </form>
        ) : null}
        <form class="stack" method="post" action="/auth/magic-link">
          <input type="hidden" name="returnTo" value={input.returnTo} />
          <div class="field">
            <label for="email">Email</label>
            <input
              id="email"
              name="email"
              type="email"
              required
              maxlength={320}
              autocomplete="email"
            />
          </div>
          <button class="btn" type="submit">
            Email me a sign-in link
          </button>
        </form>
      </section>
    </section>,
    undefined,
    false,
    analytics,
  );
}

export function guidePage(
  appHostname: string,
  session?: AppSession,
  analytics?: AnalyticsDocumentConfig,
  agentPrompt?: string,
) {
  return document(
    'Guide',
    <article class="guide">
      <header>
        <h1>From HackMD to your own blog</h1>
        <a class="btn" href={session ? '/editor' : '/auth/login'}>
          {session ? 'Open your editor' : 'Start publishing'}
        </a>
      </header>
      <section aria-labelledby="first-release">
        <h2 id="first-release">Get started</h2>
        <ol>
          <li>
            Open <code>{appHostname}/@you</code> to see your blog.
          </li>
          <li>
            Select <strong>Make it yours</strong>, sign in and confirm your HackMD account with a
            temporary API token.
          </li>
          <li>Choose articles, set the blog details, and review the private preview.</li>
          <li>Generate a design with AI or fine-tune it, then publish when the draft is ready.</li>
        </ol>
        <p>VibeLog imports only public, published HackMD notes.</p>
        {agentPrompt ? (
          <>
            <p>To use a coding agent instead, give it this prompt.</p>
            {agentPromptEntry(agentPrompt, 'guide')}
          </>
        ) : null}
      </section>
      <section aria-labelledby="updates">
        <h2 id="updates">Update and publish</h2>
        <p>
          Select <strong>Sync now</strong> to refresh articles in your private draft, then publish
          from the editor. If a sync fails, your draft and live site stay as they were.{' '}
          <strong>Release history</strong> restores an earlier live version without changing the
          draft.
        </p>
      </section>
      <section aria-labelledby="blog-features">
        <h2 id="blog-features">Design and built-in features</h2>
        <p>Every blog includes search, RSS, a sitemap, llms.txt, and per-post Markdown.</p>
        <p>
          AI chooses the layout, typography, colors and spacing. VibeLog checks the design and
          builds the pages, search and feeds itself.
        </p>
        <p>
          AI sees your blog details, content statistics, saved design and prompt, not full articles.
          For a <code>/@you</code> preview, it also reads the titles, tags and first 300 characters
          of your 12 newest public notes.
        </p>
      </section>
    </article>,
    session,
    Boolean(agentPrompt),
    analytics,
  );
}

function OperationOutput({
  operation,
  successUrl,
  feedbackKey,
}: {
  operation?: OperationRecord;
  successUrl?: string;
  feedbackKey?: string;
}) {
  const pending = operation && (operation.status === 'queued' || operation.status === 'running');
  const progress = operation ? operationProgress(operation) : null;
  const state = operation?.status ?? 'idle';
  return (
    <div
      class="operation-feedback"
      data-operation-feedback
      data-feedback-slot={feedbackKey}
      data-state={state}
    >
      <div class="operation-status-row">
        <span class="operation-indicator" aria-hidden="true"></span>
        <output
          class="operation-status"
          data-variant={operation?.status === 'failed' ? 'destructive' : undefined}
          aria-live="polite"
          tabindex={-1}
          data-operation-status
          data-poll-url={pending ? `/api/operations/${operation.id}` : undefined}
          data-success-url={successUrl}
        >
          {operation ? operationMessage(operation) : ''}
        </output>
      </div>
      <progress
        data-operation-progress
        aria-label="Operation progress"
        hidden={progress?.kind !== 'determinate'}
        max={progress?.kind === 'determinate' ? progress.max : undefined}
        value={progress?.kind === 'determinate' ? progress.value : undefined}
      ></progress>
    </div>
  );
}

const LANGUAGE_SUGGESTIONS = [
  'en',
  'en-US',
  'en-GB',
  'zh-Hant',
  'zh-Hans',
  'ja',
  'ko',
  'es',
  'fr',
  'de',
  'pt-BR',
  'it',
];

function BlogLanguageField({ value, id, listId }: { value: string; id: string; listId: string }) {
  return (
    <div class="field">
      <label for={id}>Blog language</label>
      <input
        id={id}
        name="language"
        required
        pattern="[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*"
        value={value}
        list={listId}
        autocomplete="off"
        autocapitalize="none"
        spellcheck={false}
      />
      <datalist id={listId}>
        {LANGUAGE_SUGGESTIONS.map((language) => (
          <option value={language} />
        ))}
      </datalist>
    </div>
  );
}

function PreviewPathInput({ value }: { value: string }) {
  return <input type="hidden" name="previewPath" value={value} data-preview-path-input />;
}

function deletionErrorMessage(error?: DeletionError): string | null {
  if (error === 'confirmation') return 'Confirmation did not match. Nothing was deleted.';
  if (error === 'busy') return 'Wait for the current operation to finish, then try again.';
  if (error === 'cleanup') return 'Deletion could not finish. Retry to remove the remaining data.';
  return null;
}

function DeletionForms({
  session,
  blog,
  appHostname,
  error,
}: {
  session: AppSession;
  blog?: BlogRecord | null;
  appHostname: string;
  error?: DeletionError;
}) {
  const hostname = blog ? `${blog.username}.${appHostname}` : null;
  const message = deletionErrorMessage(error);
  return (
    <div class="deletion-actions">
      {message ? (
        <div class="alert" data-variant="destructive" role="alert">
          <section>{message}</section>
        </div>
      ) : null}
      {blog ? (
        <section class="deletion-action">
          <div>
            <strong>Delete blog</strong>
            <p class="muted">
              Remove the public site, drafts, releases, and designs. Your account stays available.
            </p>
          </div>
          <form class="stack" method="post" action="/actions/blog/delete">
            <input type="hidden" name="csrfToken" value={session.csrfToken} />
            <div class="field">
              <label for="deleteBlogConfirmation">
                Type <strong>{hostname}</strong> to confirm
              </label>
              <input
                id="deleteBlogConfirmation"
                name="confirmation"
                required
                autocomplete="off"
                autocapitalize="none"
                spellcheck={false}
              />
            </div>
            <button class="btn" data-variant="destructive" type="submit">
              Delete blog
            </button>
          </form>
        </section>
      ) : null}
      <section class="deletion-action">
        <div>
          <strong>Delete account</strong>
          <p class="muted">Permanently remove your account and any connected blog.</p>
        </div>
        <form class="stack" method="post" action="/actions/account/delete">
          <input type="hidden" name="csrfToken" value={session.csrfToken} />
          <div class="field">
            <label for="deleteAccountConfirmation">
              Type <strong>{session.user.email}</strong> to confirm
            </label>
            <input
              id="deleteAccountConfirmation"
              name="confirmation"
              type="email"
              required
              autocomplete="off"
              autocapitalize="none"
              spellcheck={false}
            />
          </div>
          <button class="btn" data-variant="destructive" type="submit">
            Delete account
          </button>
        </form>
      </section>
    </div>
  );
}

export function onboardingPage(
  session: AppSession,
  blog: BlogRecord | null,
  operation: OperationRecord | null,
  appHostname: string,
  options: { deleted?: boolean; deletionError?: DeletionError } = {},
) {
  const failed = blog?.state === 'failed' ? blog.lastError : null;
  const busy = operation?.status === 'queued' || operation?.status === 'running';
  return document(
    'Connect HackMD',
    <section class="auth-shell card">
      <header>
        <h1>Connect your HackMD</h1>
      </header>
      <section class="stack">
        {options.deleted ? (
          <div class="alert" role="status">
            <section>Your previous blog was deleted.</section>
          </div>
        ) : null}
        {failed ? (
          <div id="hackmd-error" class="alert" data-variant="destructive" role="alert">
            <section>{failed}</section>
          </div>
        ) : null}
        {blog ? (
          <form
            class="stack"
            method="post"
            action="/actions/blog/connect"
            data-operation
            data-success-url="/editor"
            aria-busy={busy ? 'true' : undefined}
          >
            <input type="hidden" name="csrfToken" value={session.csrfToken} />
            <input type="hidden" name="stateVersion" value={blogStateVersion(blog)} />
            <div class="field">
              <label for="username">Blog address</label>
              <input
                id="username"
                name="username"
                required
                minlength={3}
                maxlength={32}
                pattern={'[a-z0-9](?:[a-z0-9\\-]{1,30}[a-z0-9])'}
                value={blog.username}
                readonly={!canRecoverInitialSync(blog) || busy}
                autocomplete="off"
                autocapitalize="none"
                spellcheck={false}
                data-blog-handle
                aria-describedby="blog-address-preview"
                aria-errormessage="blog-address-error"
              />
              <span
                id="blog-address-error"
                class="inline-error"
                data-blog-address-error
                hidden
              ></span>
              <p class="field-preview" id="blog-address-preview">
                <span data-blog-hostname data-host-suffix={appHostname}>
                  {blog.username}.{appHostname}
                </span>
              </p>
            </div>
            <div class="field">
              <label for="hackmdUsername">HackMD username</label>
              <input
                id="hackmdUsername"
                name="hackmdUsername"
                required
                maxlength={100}
                value={blog.hackmdUsername}
                readonly
                autocomplete="off"
                autocapitalize="none"
                spellcheck={false}
                aria-describedby={failed ? 'hackmd-error' : undefined}
              />
              <p class="field-preview">
                <a
                  href={`https://hackmd.io/@${encodeURIComponent(blog.hackmdUsername)}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  https://hackmd.io/@{blog.hackmdUsername}
                </a>
              </p>
            </div>
            <BlogLanguageField
              id="blogLanguage"
              listId="language-suggestions"
              value={blog.language}
            />
            <button class="btn" type="submit" disabled={busy}>
              Retry sync
            </button>
            <OperationOutput operation={operation ?? undefined} />
          </form>
        ) : (
          <form class="stack" method="get" action="/onboarding">
            <div class="field">
              <label for="hackmd">Your HackMD username</label>
              <input
                id="hackmd"
                name="hackmd"
                required
                maxlength={100}
                placeholder="you"
                autocomplete="off"
                autocapitalize="none"
                spellcheck={false}
                aria-describedby="hackmd-claim-hint"
              />
              <p class="field-preview" id="hackmd-claim-hint">
                hackmd.io/@you becomes {appHostname}/@you
              </p>
            </div>
            <button class="btn" type="submit">
              Continue
            </button>
          </form>
        )}
        <details
          class="editor-disclosure danger-zone"
          data-disclosure-key="danger-zone"
          open={Boolean(options.deletionError)}
        >
          <summary>
            <span>Danger zone</span>
          </summary>
          <div class="disclosure-body">
            <DeletionForms
              session={session}
              blog={blog}
              appHostname={appHostname}
              error={options.deletionError}
            />
          </div>
        </details>
      </section>
    </section>,
    session,
    true,
  );
}

interface EditorPageInput {
  session: AppSession;
  blog: BlogRecord;
  designs: DesignRevisionRecord[];
  activeDesign: DesignRevisionRecord;
  published: PublishedReleaseRecord | null;
  releases: PublishedReleaseRecord[];
  previewUrl: string | null;
  previewToken: string;
  previewOrigin: string;
  previewPath: string;
  publicUrl: string;
  appHostname: string;
  operation?: OperationRecord | null;
  deletionError?: DeletionError;
  agentPrompt?: string;
}

const CONTROL_OPTIONS = {
  preset: [
    ['minimal', 'Minimal'],
    ['editorial', 'Editorial'],
    ['notebook', 'Notebook'],
  ],
  bodyFont: [
    ['system-sans', 'Sans'],
    ['system-serif', 'Serif'],
    ['system-mono', 'Mono'],
  ],
  headingFont: [
    ['system-sans', 'Sans'],
    ['system-serif', 'Serif'],
    ['system-mono', 'Mono'],
  ],
  scale: [
    ['compact', 'Compact'],
    ['comfortable', 'Medium'],
    ['large', 'Large'],
  ],
  contentWidth: [
    ['narrow', 'Narrow'],
    ['medium', 'Medium'],
    ['wide', 'Wide'],
  ],
  density: [
    ['compact', 'Compact'],
    ['comfortable', 'Comfortable'],
  ],
  radius: [
    ['none', 'Square'],
    ['soft', 'Soft'],
    ['round', 'Round'],
  ],
  headerStyle: [
    ['compact', 'Compact'],
    ['centered', 'Centered'],
    ['masthead', 'Masthead'],
  ],
  footerStyle: [
    ['minimal', 'Minimal'],
    ['profile', 'Profile'],
  ],
  postListStyle: [
    ['divided', 'Divided'],
    ['cards', 'Cards'],
    ['numbered', 'Numbered'],
  ],
  indexLayout: [
    ['list', 'List'],
    ['grid', 'Grid'],
    ['magazine', 'Magazine'],
  ],
  articleLayout: [
    ['reading', 'Reading'],
    ['wide', 'Wide'],
    ['with-aside', 'With aside'],
  ],
  articleToc: [
    ['auto-inline', 'Inline'],
    ['auto-aside', 'Aside'],
    ['hidden', 'Hidden'],
  ],
  articleHeader: [
    ['simple', 'Simple'],
    ['editorial', 'Editorial'],
  ],
  articleMetadata: [
    ['compact', 'Compact'],
    ['detailed', 'Detailed'],
  ],
  articleNavigation: [
    ['links', 'Links'],
    ['cards', 'Cards'],
  ],
  codeBlockStyle: [
    ['plain', 'Plain'],
    ['panel', 'Panel'],
  ],
} as const;

type PreviewKind = 'visual' | 'structural';

function ChoiceGroup({
  legend,
  name,
  options,
  value,
  previewKind = 'structural',
}: {
  legend: string;
  name: string;
  options: readonly (readonly [string, string])[];
  value: string;
  previewKind?: PreviewKind;
}) {
  return (
    <fieldset class="fieldset">
      <legend>{legend}</legend>
      <div class="choice-grid">
        {options.map(([option, label]) => (
          <label class="choice">
            <input
              type="radio"
              name={name}
              value={option}
              checked={value === option}
              data-theme-control
              data-preview-kind={previewKind}
            />
            <span>{label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function SelectField({
  label,
  name,
  value,
  options,
  previewKind = 'structural',
}: {
  label: string;
  name: string;
  value: string | number;
  options: readonly (readonly [string | number, string])[];
  previewKind?: PreviewKind;
}) {
  return (
    <label class="field">
      <span>{label}</span>
      <select name={name} data-theme-control data-preview-kind={previewKind}>
        {options.map(([option, text]) => (
          <option value={String(option)} selected={String(value) === String(option)}>
            {text}
          </option>
        ))}
      </select>
    </label>
  );
}

function HomeSectionControls({
  id,
  section,
  region,
  regions,
}: {
  id: string;
  section: BlogDesignSpecV2['pages']['home']['sections'][string];
  region: string;
  regions: string[];
}) {
  const prefix = `home:${id}:`;
  return (
    <div class="composition-fields">
      <SelectField
        label="Region"
        name={`${prefix}region`}
        value={region}
        options={regions.map((name) => [name, name])}
      />
      {section.type === 'intro' ? (
        <>
          <SelectField
            label="Variant"
            name={`${prefix}variant`}
            value={section.variant}
            options={[
              ['minimal', 'Minimal'],
              ['centered', 'Centered'],
              ['split', 'Split'],
            ]}
          />
          <SelectField
            label="Show author"
            name={`${prefix}showAuthor`}
            value={String(section.showAuthor)}
            options={[
              ['true', 'Yes'],
              ['false', 'No'],
            ]}
          />
        </>
      ) : null}
      {section.type === 'posts' ? (
        <>
          <SelectField
            label="Variant"
            name={`${prefix}variant`}
            value={section.variant}
            options={[
              ['hero', 'Hero'],
              ['split', 'Split'],
              ['list', 'List'],
              ['cards', 'Cards'],
              ['grid', 'Grid'],
            ]}
          />
          <SelectField
            label="Source"
            name={`${prefix}source`}
            value={section.source.strategy}
            options={[
              ['latest', 'Latest'],
              ['recently-updated', 'Recently updated'],
            ]}
          />
          <SelectField
            label="Posts"
            name={`${prefix}limit`}
            value={section.limit}
            options={[
              [1, '1'],
              [2, '2'],
              [3, '3'],
              [5, '5'],
              [6, '6'],
              [9, '9'],
            ]}
          />
          <SelectField
            label="Columns"
            name={`${prefix}columns`}
            value={section.columns ?? 1}
            options={[
              [1, '1'],
              [2, '2'],
              [3, '3'],
            ]}
          />
        </>
      ) : null}
      {section.type === 'topics' ? (
        <>
          <SelectField
            label="Variant"
            name={`${prefix}variant`}
            value={section.variant}
            options={[
              ['list', 'List'],
              ['cloud', 'Cloud'],
            ]}
          />
          <SelectField
            label="Topics"
            name={`${prefix}limit`}
            value={section.limit}
            options={[
              [6, '6'],
              [12, '12'],
              [24, '24'],
            ]}
          />
        </>
      ) : null}
      {section.type === 'author' && (
        <SelectField
          label="Variant"
          name={`${prefix}variant`}
          value={section.variant}
          options={[
            ['compact', 'Compact'],
            ['profile', 'Profile'],
          ]}
        />
      )}
    </div>
  );
}

function PresentationControls({
  label,
  path,
  presentation,
}: {
  label: string;
  path: string;
  presentation?: PresentationSpec;
}) {
  const labels: Record<keyof PresentationSpec, string> = {
    emphasis: 'Emphasis',
    width: 'Width',
    align: 'Align',
    surface: 'Surface',
    density: 'Density',
    spacing: 'Spacing',
    frame: 'Frame',
  };
  return (
    <fieldset class="style-rule-controls">
      <legend>{label}</legend>
      <div class="composition-fields">
        {(
          Object.entries(PRESENTATION_OPTIONS) as [keyof PresentationSpec, readonly string[]][]
        ).map(([field, values]) => (
          <SelectField
            label={labels[field]}
            name={`presentation:${path}:${field}`}
            value={presentation?.[field] ?? ''}
            options={values.map((value) => [value, value || 'Default'])}
            previewKind="visual"
          />
        ))}
      </div>
    </fieldset>
  );
}

function isUpdatedOnAnotherUtcDate(publishedAt: string, updatedAt?: string): updatedAt is string {
  return Boolean(
    updatedAt &&
    Date.parse(updatedAt) > Date.parse(publishedAt) &&
    updatedAt.slice(0, 10) !== publishedAt.slice(0, 10),
  );
}

function PublicationArticles({
  label,
  posts,
  variant,
}: {
  label: string;
  posts: SyncedPostSummary[];
  variant: 'added' | 'updated' | 'removed';
}) {
  if (posts.length === 0) return null;
  return (
    <section class="publication-change-group">
      <h4>
        <span class="badge" data-variant={variant}>
          {label} {posts.length}
        </span>
      </h4>
      <ul>
        {posts.map((post) => (
          <li>{post.title}</li>
        ))}
      </ul>
    </section>
  );
}

function PublicationSummary({
  blog,
  activeDesign,
  published,
  liveDesign,
  hasChanges,
}: {
  blog: BlogRecord;
  activeDesign: DesignRevisionRecord;
  published: PublishedReleaseRecord | null;
  liveDesign?: DesignRevisionRecord;
  hasChanges: boolean;
}) {
  const diff = calculatePublicationDiff(blog, activeDesign, published);
  const articleChangeCount = diff.added.length + diff.updated.length + diff.removed.length;
  if (diff.mode === 'tracked' && !hasChanges) return null;

  return (
    <section class="publication-summary" aria-label="Release changes">
      {diff.mode === 'first' ? (
        <>
          <div class="publication-badges">
            <span class="badge" data-variant="added">
              {diff.includedCount} articles
            </span>
          </div>
          <p>Design: {activeDesign.description}</p>
        </>
      ) : null}
      {diff.mode === 'legacy' ? (
        <div class="alert">
          <section>
            <p>This release has no change list. Publish again to track changes.</p>
            {diff.themeChanged ? (
              <p>
                Design: {liveDesign?.description ?? 'Previous design'} → {activeDesign.description}
              </p>
            ) : null}
            {diff.rebuilt ? <p>The draft was rebuilt after the last release.</p> : null}
          </section>
        </div>
      ) : null}
      {diff.mode === 'tracked' ? (
        <>
          <div class="publication-badges" aria-label="Release change types">
            {diff.added.length ? (
              <span class="badge" data-variant="added">
                Added {diff.added.length}
              </span>
            ) : null}
            {diff.updated.length ? (
              <span class="badge" data-variant="updated">
                Updated {diff.updated.length}
              </span>
            ) : null}
            {diff.removed.length ? (
              <span class="badge" data-variant="removed">
                Removed {diff.removed.length}
              </span>
            ) : null}
            {diff.identityChanges.length ? (
              <span class="badge" data-variant="neutral">
                Blog details
              </span>
            ) : null}
            {diff.themeChanged ? (
              <span class="badge" data-variant="neutral">
                Design
              </span>
            ) : null}
            {diff.rebuilt ? (
              <span class="badge" data-variant="neutral">
                Draft rebuilt
              </span>
            ) : null}
          </div>
          {diff.themeChanged ? (
            <p>
              Design: {liveDesign?.description ?? 'Published design'} → {activeDesign.description}
            </p>
          ) : null}
          {articleChangeCount ? (
            <details class="publication-details">
              <summary>Article changes ({articleChangeCount})</summary>
              <div class="publication-change-list">
                <PublicationArticles label="Added" posts={diff.added} variant="added" />
                <PublicationArticles label="Updated" posts={diff.updated} variant="updated" />
                <PublicationArticles label="Removed" posts={diff.removed} variant="removed" />
              </div>
            </details>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

export function editorPage(input: EditorPageInput) {
  const { blog, designs, activeDesign, published, releases } = input;
  const controls = themeControlValues(activeDesign.config);
  const home = activeDesign.config.pages.home;
  const homeEntries = Object.entries(home.regions).flatMap(([region, ids]) =>
    ids.map((id, index) => ({ id, index, region, count: ids.length, section: home.sections[id] })),
  );
  const designsById = new Map(designs.map((design) => [design.id, design]));
  const liveDesign = published?.themeRevisionId
    ? designsById.get(published.themeRevisionId)
    : undefined;
  const busy = Boolean(
    input.operation &&
    (input.operation.status === 'queued' || input.operation.status === 'running'),
  );
  const hasChanges =
    !published ||
    published.contentVersion !== blog.contentVersion ||
    published.themeRevisionId !== activeDesign.id;
  const publication = !published
    ? { label: 'Not published', variant: 'pending' }
    : hasChanges
      ? { label: 'Unpublished changes', variant: 'pending' }
      : { label: 'Live version is current', variant: 'live' };
  const publishLabel = !published
    ? 'Publish first release'
    : hasChanges
      ? 'Publish changes'
      : 'Already current';
  const identityOperation =
    input.operation?.type === 'sync' && syncOperationIntent(input.operation.payload) === 'identity'
      ? input.operation
      : undefined;
  const contentOperation =
    input.operation?.type === 'sync' && syncOperationIntent(input.operation.payload) === 'content'
      ? input.operation
      : undefined;
  const selectionOperation =
    input.operation?.type === 'sync' && syncOperationIntent(input.operation.payload) === 'selection'
      ? input.operation
      : undefined;
  const includedPosts = blog.contentManifest?.filter((post) => post.included).length ?? 0;
  const designSuccessUrl = editorUrlWithPreviewPath(input.previewPath);

  return document(
    'Edit blog',
    <>
      <p class="visually-hidden" aria-live="polite" data-page-status></p>
      <div class="editor" data-editor-root data-inspector="open">
        <header class="editor-bar">
          <div class="workspace-title-row">
            <h1 class="workspace-title">{blog.title ?? blog.username}</h1>
            <span class="badge" data-variant={publication.variant}>
              {publication.label}
            </span>
            <span class="preview-address" aria-hidden="true">
              {blog.username}.{input.appHostname}
            </span>
          </div>
          <div class="editor-bar-actions">
            <div
              class="preview-widths"
              role="group"
              aria-label="Preview width"
              data-preview-widths
              hidden
            >
              {(
                [
                  ['desktop', 'Desktop'],
                  ['tablet', 'Tablet'],
                  ['mobile', 'Mobile'],
                ] as const
              ).map(([value, label]) => (
                <button
                  class="btn"
                  data-variant="ghost"
                  data-size="compact"
                  type="button"
                  data-preview-width={value}
                  aria-pressed={value === 'desktop' ? 'true' : 'false'}
                >
                  {label}
                </button>
              ))}
            </div>
            {published ? (
              <a
                class="btn"
                data-variant="outline"
                data-size="compact"
                href={input.publicUrl}
                target="_blank"
                rel="noreferrer"
              >
                View live site <span aria-hidden="true">↗</span>
              </a>
            ) : null}
            <button
              class="btn inspector-toggle"
              data-variant="outline"
              data-size="compact"
              type="button"
              aria-controls="blog-controls"
              aria-expanded="true"
              aria-keyshortcuts={'\\'}
              title={'Show or hide the panel (\\)'}
              data-inspector-toggle
              hidden
            >
              Hide panel
            </button>
          </div>
          {blog.lastError ? (
            <div class="alert" data-variant="destructive" role="alert">
              <section>{blog.lastError}</section>
            </div>
          ) : null}
        </header>

        <section class="preview-panel" aria-label="Blog preview">
          <div class="preview-frame" data-preview-frame>
            {input.previewUrl ? (
              <iframe
                class="preview"
                src={input.previewUrl}
                data-preview-url={input.previewUrl}
                data-preview-origin={input.previewOrigin}
                title={`Live preview of ${blog.title ?? blog.username}`}
                sandbox="allow-same-origin allow-scripts"
              ></iframe>
            ) : (
              <div class="preview-empty">
                <p>Your preview appears after the first content sync.</p>
                <a href="#content">Go to content</a>
              </div>
            )}
          </div>
        </section>

        <section
          class="controls"
          id="blog-controls"
          aria-label="Blog controls"
          data-default-tab={blog.draftArtifactId ? 'appearance' : 'content'}
        >
          <div
            class="inspector-tabs"
            role="tablist"
            aria-label="Blog controls"
            data-inspector-tabs
            hidden
          >
            {(
              [
                ['content', 'Content'],
                ['appearance', 'Design'],
                ['publish', 'Publish'],
              ] as const
            ).map(([id, label]) => (
              <button
                class="inspector-tab"
                type="button"
                role="tab"
                id={`${id}-tab`}
                aria-controls={id}
                aria-selected="false"
                data-tab={id}
              >
                {label}
              </button>
            ))}
          </div>
          {input.agentPrompt ? agentPromptEntry(input.agentPrompt, 'editor') : null}
          <section
            class="workflow-section"
            id="content"
            aria-labelledby="content-title"
            data-tab-panel="content"
          >
            <header class="workflow-heading">
              <div>
                <h2 id="content-title">Content</h2>
              </div>
            </header>
            <div class="card workflow-card">
              <section class="action-row">
                <div>
                  <a
                    href={`https://hackmd.io/@${encodeURIComponent(blog.hackmdUsername)}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    @{blog.hackmdUsername} on HackMD
                  </a>
                  {blog.lastSyncedAt ? (
                    <p class="muted">
                      <time datetime={blog.lastSyncedAt}>
                        {new Date(blog.lastSyncedAt).toLocaleString('en')}
                      </time>
                    </p>
                  ) : null}
                </div>
                <form
                  class="compact-stack action-form"
                  method="post"
                  action="/actions/blog/sync"
                  data-operation
                  aria-busy={contentOperation ? 'true' : undefined}
                >
                  <input type="hidden" name="csrfToken" value={input.session.csrfToken} />
                  <PreviewPathInput value={input.previewPath} />
                  <button
                    class="btn"
                    data-variant="outline"
                    type="submit"
                    disabled={busy}
                    data-focus-key="sync"
                  >
                    Sync now
                  </button>
                  <OperationOutput operation={contentOperation} />
                </form>
              </section>

              {blog.contentManifest ? (
                <details class="editor-disclosure" data-disclosure-key="articles">
                  <summary>
                    <span>Articles</span>
                    <small>
                      {includedPosts} of {blog.contentManifest.length} included
                    </small>
                  </summary>
                  <div class="disclosure-body">
                    <form
                      method="post"
                      action="/actions/blog/selection"
                      data-operation
                      aria-busy={selectionOperation ? 'true' : undefined}
                    >
                      <input type="hidden" name="csrfToken" value={input.session.csrfToken} />
                      <PreviewPathInput value={input.previewPath} />
                      {blog.contentManifest.length > 0 ? (
                        <fieldset class="fieldset content-list">
                          <legend class="visually-hidden">Select articles for the blog</legend>
                          {blog.contentManifest.map((post) => (
                            <label class="content-choice">
                              <input
                                type="checkbox"
                                name={`article:${post.slug}`}
                                value="included"
                                checked={post.included}
                              />
                              <span class="content-choice-main">
                                <span>{post.title}</span>
                                <span class="content-dates">
                                  <time datetime={post.publishedAt}>
                                    {new Date(post.publishedAt).toLocaleDateString('en')}
                                  </time>
                                  {isUpdatedOnAnotherUtcDate(post.publishedAt, post.updatedAt) ? (
                                    <>
                                      {' '}
                                      · Updated{' '}
                                      <time datetime={post.updatedAt}>
                                        {new Date(post.updatedAt).toLocaleDateString('en')}
                                      </time>
                                    </>
                                  ) : null}
                                </span>
                                {(post.tags?.length ?? 0) > 0 ? (
                                  <span class="content-tags" aria-label="Article topics">
                                    {post.tags?.map((tag) => (
                                      <span class="badge" data-variant="neutral">
                                        {tag.name}
                                      </span>
                                    ))}
                                  </span>
                                ) : null}
                              </span>
                            </label>
                          ))}
                        </fieldset>
                      ) : (
                        <p class="muted">This sync contains no articles.</p>
                      )}
                      <button
                        class="btn"
                        type="submit"
                        disabled={busy || blog.contentManifest.length === 0}
                        data-focus-key="selection"
                      >
                        Save article selection
                      </button>
                      <OperationOutput operation={selectionOperation} />
                    </form>
                  </div>
                </details>
              ) : null}

              <details class="editor-disclosure" data-disclosure-key="blog-details">
                <summary>
                  <span>Blog details</span>
                </summary>
                <div class="disclosure-body">
                  <form
                    method="post"
                    action="/actions/blog/identity"
                    data-operation
                    aria-busy={identityOperation ? 'true' : undefined}
                  >
                    <input type="hidden" name="csrfToken" value={input.session.csrfToken} />
                    <PreviewPathInput value={input.previewPath} />
                    <div class="field">
                      <label for="blogTitle">Blog title</label>
                      <input
                        id="blogTitle"
                        name="title"
                        required
                        minlength={1}
                        maxlength={80}
                        value={blog.title ?? ''}
                        aria-errormessage="blog-title-error"
                      />
                      <span id="blog-title-error" class="validation-error">
                        <span aria-hidden="true">!</span> Enter a title between 1 and 80 characters.
                      </span>
                    </div>
                    <div class="field">
                      <label for="blogDescription">Blog description</label>
                      <textarea id="blogDescription" name="description" maxlength={240}>
                        {blog.description ?? ''}
                      </textarea>
                    </div>
                    <BlogLanguageField
                      id="editorBlogLanguage"
                      listId="editor-language-suggestions"
                      value={blog.language}
                    />
                    <button class="btn" type="submit" disabled={busy} data-focus-key="identity">
                      Save blog details
                    </button>
                    <OperationOutput operation={identityOperation} />
                  </form>
                </div>
              </details>
            </div>
          </section>

          <section
            class="workflow-section"
            id="appearance"
            aria-labelledby="appearance-title"
            data-tab-panel="appearance"
          >
            <header class="workflow-heading">
              <div>
                <h2 id="appearance-title">Design</h2>
              </div>
            </header>
            <div class="card workflow-card">
              <section class="theme-summary">
                <strong>{activeDesign.description}</strong>
              </section>
              <form
                method="post"
                action="/actions/design/apply"
                data-operation
                data-editor-submit
                data-mixed-actions
                data-theme-studio
              >
                <input type="hidden" name="csrfToken" value={input.session.csrfToken} />
                <input type="hidden" name="previewToken" value={input.previewToken} />
                <PreviewPathInput value={input.previewPath} />

                <section class="studio-primary">
                  <div class="studio-primary-body">
                    <div class="field">
                      <label for="prompt">Describe the reading experience</label>
                      <textarea
                        id="prompt"
                        name="prompt"
                        required
                        minlength={1}
                        maxlength={1000}
                        placeholder="A restrained independent magazine for long articles"
                      ></textarea>
                    </div>
                    <button
                      class="btn studio-primary-action"
                      type="submit"
                      formaction="/actions/design/generate"
                      data-operation-submit
                      data-feedback-target="ai"
                      data-focus-key="generate"
                      aria-keyshortcuts="Meta+Enter Control+Enter"
                      disabled={busy}
                    >
                      Generate with AI <kbd aria-hidden="true">⌘/Ctrl + Enter</kbd>
                    </button>
                    <div class="design-presets" role="group" aria-labelledby="design-presets-title">
                      <p class="design-presets-heading" id="design-presets-title">
                        Instant styles
                      </p>
                      <div class="prompt-starters">
                        {Object.entries(DESIGN_PRESETS).map(([id, preset]) => (
                          <button
                            class="btn prompt-chip"
                            data-variant="outline"
                            data-size="compact"
                            type="submit"
                            formaction="/actions/design/preset"
                            formnovalidate
                            name="designPreset"
                            value={id}
                            data-operation-submit
                            data-feedback-target="ai"
                            data-design-preset={id}
                            disabled={busy}
                          >
                            {preset.label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <OperationOutput
                      operation={
                        input.operation?.type === 'generate_design' ? input.operation : undefined
                      }
                      successUrl={designSuccessUrl}
                      feedbackKey="ai"
                    />
                  </div>
                </section>

                <section class="fine-tune" aria-labelledby="fine-tune-title">
                  <h3 id="fine-tune-title" class="fine-tune-title">
                    Fine-tune
                  </h3>
                  <details
                    class="editor-disclosure fine-tune-group"
                    data-disclosure-key="fine-layout"
                  >
                    <summary>
                      <span>Layout</span>
                    </summary>
                    <div class="disclosure-body theme-control-stack">
                      <ChoiceGroup
                        legend="Layout preset"
                        name="preset"
                        options={CONTROL_OPTIONS.preset}
                        value={controls.preset}
                        previewKind="visual"
                      />
                      <ChoiceGroup
                        legend="Header"
                        name="headerStyle"
                        options={CONTROL_OPTIONS.headerStyle}
                        value={controls.headerStyle}
                      />
                      <ChoiceGroup
                        legend="Footer"
                        name="footerStyle"
                        options={CONTROL_OPTIONS.footerStyle}
                        value={controls.footerStyle}
                      />
                      <ChoiceGroup
                        legend="Posts page"
                        name="indexLayout"
                        options={CONTROL_OPTIONS.indexLayout}
                        value={controls.indexLayout}
                      />
                      <ChoiceGroup
                        legend="Article list"
                        name="postListStyle"
                        options={CONTROL_OPTIONS.postListStyle}
                        value={controls.postListStyle}
                      />
                      <fieldset class="fieldset">
                        <legend>Posts page metadata</legend>
                        <div class="composition-fields">
                          <SelectField
                            label="Columns"
                            name="indexColumns"
                            value={activeDesign.config.pages.index.columns ?? 1}
                            options={[
                              [1, '1'],
                              [2, '2'],
                              [3, '3'],
                            ]}
                          />
                          <SelectField
                            label="Descriptions"
                            name="indexShowDescription"
                            value={String(activeDesign.config.pages.index.item.showDescription)}
                            options={[
                              ['true', 'Show'],
                              ['false', 'Hide'],
                            ]}
                          />
                          <SelectField
                            label="Topics"
                            name="indexShowTags"
                            value={String(activeDesign.config.pages.index.item.showTags)}
                            options={[
                              ['true', 'Show'],
                              ['false', 'Hide'],
                            ]}
                          />
                        </div>
                      </fieldset>
                    </div>
                  </details>

                  <details
                    class="editor-disclosure fine-tune-group"
                    data-disclosure-key="fine-home"
                  >
                    <summary>
                      <span>Homepage</span>
                    </summary>
                    <div class="disclosure-body theme-control-stack">
                      <fieldset class="fieldset">
                        <legend>Homepage sections</legend>
                        <SelectField
                          label="Page layout"
                          name="homeLayout"
                          value={home.layout}
                          options={[
                            ['stack', 'Stack'],
                            ['sidebar', 'Sidebar'],
                            ['magazine', 'Magazine'],
                          ]}
                        />
                        <ol class="composition-list">
                          {homeEntries.map(
                            ({ id, index, region, count, section }) =>
                              section && (
                                <li class="composition-item">
                                  <div class="composition-head">
                                    <strong>
                                      {section.type} · {id}
                                    </strong>
                                    <span class="composition-actions">
                                      <button
                                        class="btn"
                                        data-variant="ghost"
                                        data-size="compact"
                                        type="submit"
                                        formnovalidate
                                        name="compositionAction"
                                        value={`up:${id}`}
                                        title="Move up"
                                        data-operation-submit
                                        data-feedback-target="fine-tune"
                                        disabled={busy || index === 0}
                                      >
                                        <span aria-hidden="true">↑</span>
                                        <span class="visually-hidden">Move up</span>
                                      </button>
                                      <button
                                        class="btn"
                                        data-variant="ghost"
                                        data-size="compact"
                                        type="submit"
                                        formnovalidate
                                        name="compositionAction"
                                        value={`down:${id}`}
                                        title="Move down"
                                        data-operation-submit
                                        data-feedback-target="fine-tune"
                                        disabled={busy || index === count - 1}
                                      >
                                        <span aria-hidden="true">↓</span>
                                        <span class="visually-hidden">Move down</span>
                                      </button>
                                      <button
                                        class="btn"
                                        data-variant="ghost"
                                        data-size="compact"
                                        type="submit"
                                        formnovalidate
                                        name="compositionAction"
                                        value={`remove:${id}`}
                                        title="Remove"
                                        data-operation-submit
                                        data-feedback-target="fine-tune"
                                        disabled={busy}
                                      >
                                        <span aria-hidden="true">✕</span>
                                        <span class="visually-hidden">Remove</span>
                                      </button>
                                    </span>
                                  </div>
                                  <HomeSectionControls
                                    id={id}
                                    section={section}
                                    region={region}
                                    regions={Object.keys(home.regions)}
                                  />
                                </li>
                              ),
                          )}
                        </ol>
                        <div class="field">
                          <label for="addSectionType">Add section</label>
                          <select id="addSectionType" name="addSectionType">
                            <option value="intro">Intro</option>
                            <option value="posts">Posts</option>
                            <option value="topics">Topics</option>
                            <option value="author">Author</option>
                          </select>
                        </div>
                        <button
                          class="btn"
                          data-variant="outline"
                          type="submit"
                          formnovalidate
                          name="compositionAction"
                          value="add"
                          data-operation-submit
                          data-feedback-target="fine-tune"
                          disabled={busy || homeEntries.length >= 8}
                        >
                          Add section
                        </button>
                      </fieldset>
                    </div>
                  </details>

                  <details
                    class="editor-disclosure fine-tune-group"
                    data-disclosure-key="fine-article"
                  >
                    <summary>
                      <span>Article pages</span>
                    </summary>
                    <div class="disclosure-body theme-control-stack">
                      <ChoiceGroup
                        legend="Article layout"
                        name="articleLayout"
                        options={CONTROL_OPTIONS.articleLayout}
                        value={controls.articleLayout}
                      />
                      <ChoiceGroup
                        legend="Article header"
                        name="articleHeader"
                        options={CONTROL_OPTIONS.articleHeader}
                        value={controls.articleHeader}
                      />
                      <ChoiceGroup
                        legend="Table of contents"
                        name="articleToc"
                        options={CONTROL_OPTIONS.articleToc}
                        value={controls.articleToc}
                      />
                      <ChoiceGroup
                        legend="Article metadata"
                        name="articleMetadata"
                        options={CONTROL_OPTIONS.articleMetadata}
                        value={controls.articleMetadata}
                      />
                      <ChoiceGroup
                        legend="Article navigation"
                        name="articleNavigation"
                        options={CONTROL_OPTIONS.articleNavigation}
                        value={controls.articleNavigation}
                      />
                      <ChoiceGroup
                        legend="Code blocks"
                        name="codeBlockStyle"
                        options={CONTROL_OPTIONS.codeBlockStyle}
                        value={controls.codeBlockStyle}
                      />
                    </div>
                  </details>

                  <details
                    class="editor-disclosure fine-tune-group"
                    data-disclosure-key="fine-type"
                  >
                    <summary>
                      <span>Colors &amp; type</span>
                    </summary>
                    <div class="disclosure-body theme-control-stack">
                      <fieldset class="fieldset">
                        <legend>Color palette</legend>
                        <div class="choice-grid">
                          {Object.entries(THEME_PALETTES).map(([name, palette]) => (
                            <label class={`choice palette-choice palette-${name}`}>
                              <span class="palette-label">
                                <input
                                  type="radio"
                                  name="palette"
                                  value={name}
                                  checked={controls.palette === name}
                                  data-theme-control
                                  data-preview-kind="visual"
                                />{' '}
                                {palette.label}
                              </span>
                              <span class="swatches" aria-hidden="true">
                                <span class="swatch"></span>
                                <span class="swatch"></span>
                                <span class="swatch"></span>
                              </span>
                            </label>
                          ))}
                        </div>
                      </fieldset>
                      <ChoiceGroup
                        legend="Body font"
                        name="bodyFont"
                        options={CONTROL_OPTIONS.bodyFont}
                        value={controls.bodyFont}
                        previewKind="visual"
                      />
                      <ChoiceGroup
                        legend="Heading font"
                        name="headingFont"
                        options={CONTROL_OPTIONS.headingFont}
                        value={controls.headingFont}
                        previewKind="visual"
                      />
                      <ChoiceGroup
                        legend="Type scale"
                        name="scale"
                        options={CONTROL_OPTIONS.scale}
                        value={controls.scale}
                        previewKind="visual"
                      />
                      <ChoiceGroup
                        legend="Content width"
                        name="contentWidth"
                        options={CONTROL_OPTIONS.contentWidth}
                        value={controls.contentWidth}
                        previewKind="visual"
                      />
                      <ChoiceGroup
                        legend="Spacing"
                        name="density"
                        options={CONTROL_OPTIONS.density}
                        value={controls.density}
                        previewKind="visual"
                      />
                      <ChoiceGroup
                        legend="Corners"
                        name="radius"
                        options={CONTROL_OPTIONS.radius}
                        value={controls.radius}
                        previewKind="visual"
                      />
                    </div>
                  </details>

                  <details
                    class="editor-disclosure fine-tune-group"
                    data-disclosure-key="advanced-styles"
                  >
                    <summary>
                      <span>Presentation details</span>
                    </summary>
                    <div class="disclosure-body style-rule-list">
                      <PresentationControls
                        label="Site header"
                        path="chrome.header"
                        presentation={activeDesign.config.chrome.header.presentation}
                      />
                      <PresentationControls
                        label="Site footer"
                        path="chrome.footer"
                        presentation={activeDesign.config.chrome.footer.presentation}
                      />
                      <PresentationControls
                        label="Homepage"
                        path="home"
                        presentation={home.presentation}
                      />
                      {homeEntries.map(
                        ({ id, section }) =>
                          section && (
                            <PresentationControls
                              label={`Homepage: ${id}`}
                              path={`home.${id}`}
                              presentation={section.presentation}
                            />
                          ),
                      )}
                      <PresentationControls
                        label="Posts page"
                        path="index"
                        presentation={activeDesign.config.pages.index.presentation}
                      />
                      <PresentationControls
                        label="Post items"
                        path="index.item"
                        presentation={activeDesign.config.pages.index.item.presentation}
                      />
                      <PresentationControls
                        label="Article page"
                        path="article"
                        presentation={activeDesign.config.pages.article.presentation}
                      />
                      <PresentationControls
                        label="Article header"
                        path="article.header"
                        presentation={activeDesign.config.pages.article.header.presentation}
                      />
                      <PresentationControls
                        label="Article body"
                        path="article.prose"
                        presentation={activeDesign.config.pages.article.prose.presentation}
                      />
                      {Object.entries(activeDesign.config.pages.article.modules).map(
                        ([id, module]) => (
                          <PresentationControls
                            label={`Article: ${id}`}
                            path={`article.${id}`}
                            presentation={module.presentation}
                          />
                        ),
                      )}
                    </div>
                  </details>

                  <div class="fine-tune-actions">
                    <button
                      class="btn"
                      type="submit"
                      formnovalidate
                      disabled={busy}
                      data-operation-submit
                      data-feedback-target="fine-tune"
                      data-focus-key="save-theme"
                    >
                      Save design version
                    </button>
                    <OperationOutput
                      operation={
                        input.operation?.type === 'apply_design' ||
                        input.operation?.type === 'activate_design'
                          ? input.operation
                          : undefined
                      }
                      feedbackKey="fine-tune"
                    />
                  </div>
                </section>
                <p class="unsaved-note" data-unsaved-note hidden>
                  Build these design changes before publishing.
                </p>
              </form>

              {designs.length > 1 ? (
                <details class="editor-disclosure history" data-disclosure-key="design-history">
                  <summary>
                    <span>Design history</span>
                    <small>
                      {designs.length}
                      <span class="visually-hidden"> versions</span>
                    </small>
                  </summary>
                  <div class="disclosure-body revision-list">
                    {designs.map((theme) => (
                      <div class="revision">
                        <div>
                          <strong>{theme.description}</strong>
                          <div class="markers">
                            {theme.active ? (
                              <span class="badge" data-variant="pending">
                                Previewing
                              </span>
                            ) : null}
                            {published?.themeRevisionId === theme.id ? (
                              <span class="badge" data-variant="live">
                                Published
                              </span>
                            ) : null}
                          </div>
                          <small class="muted">
                            {new Date(theme.createdAt).toLocaleString('en')}
                          </small>
                        </div>
                        {theme.active ? null : (
                          <form
                            method="post"
                            action={`/actions/design/${theme.id}/activate`}
                            data-operation
                          >
                            <input type="hidden" name="csrfToken" value={input.session.csrfToken} />
                            <PreviewPathInput value={input.previewPath} />
                            <button
                              class="btn"
                              data-variant="outline"
                              data-size="compact"
                              type="submit"
                              disabled={busy}
                              data-focus-key="activate-theme"
                            >
                              Preview version
                            </button>
                          </form>
                        )}
                      </div>
                    ))}
                  </div>
                </details>
              ) : null}
            </div>
          </section>

          <section
            class="workflow-section"
            id="publish"
            aria-labelledby="publish-title"
            data-tab-panel="publish"
          >
            <header class="workflow-heading">
              <div>
                <h2 id="publish-title">Publish</h2>
              </div>
            </header>
            <div class="card workflow-card publish-card">
              <section>
                <PublicationSummary
                  blog={blog}
                  activeDesign={activeDesign}
                  published={published}
                  liveDesign={liveDesign}
                  hasChanges={hasChanges}
                />
                {blog.hackmdVerifiedAt ? null : (
                  <div class="alert" role="status">
                    <section>
                      Confirm your HackMD account to publish.{' '}
                      <a href={`/@${encodeURIComponent(blog.hackmdUsername)}/edit`}>
                        Confirm @{blog.hackmdUsername}
                      </a>
                    </section>
                  </div>
                )}
                <form class="stack" method="post" action="/actions/publish" data-operation>
                  <input type="hidden" name="csrfToken" value={input.session.csrfToken} />
                  <input type="hidden" name="previewToken" value={input.previewToken} />
                  <PreviewPathInput value={input.previewPath} />
                  <button
                    class="btn"
                    data-variant="publish"
                    type="submit"
                    data-publish-button
                    data-focus-key="publish"
                    disabled={
                      !blog.hackmdVerifiedAt ||
                      !blog.sourceArtifactId ||
                      !blog.draftArtifactId ||
                      !hasChanges ||
                      busy
                    }
                  >
                    {publishLabel}
                  </button>
                  <p class="publish-destination">
                    {published ? (
                      <a href={input.publicUrl} target="_blank" rel="noreferrer">
                        {input.publicUrl}
                      </a>
                    ) : (
                      input.publicUrl
                    )}
                  </p>
                  {published ? (
                    <a
                      class="btn export-link"
                      data-variant="outline"
                      data-size="compact"
                      href="/api/export"
                    >
                      Download site ZIP
                    </a>
                  ) : null}
                  <OperationOutput
                    operation={input.operation?.type === 'publish' ? input.operation : undefined}
                  />
                </form>
              </section>
              {releases.length > 1 ? (
                <details class="editor-disclosure history" data-disclosure-key="release-history">
                  <summary>
                    <span>Release history</span>
                    <small>
                      {releases.length}
                      <span class="visually-hidden"> saved</span>
                    </small>
                  </summary>
                  <div class="disclosure-body revision-list">
                    {releases.map((release) => {
                      const theme = release.themeRevisionId
                        ? designsById.get(release.themeRevisionId)
                        : undefined;
                      return (
                        <div class="revision">
                          <div>
                            <strong>{theme?.description ?? 'Published design'}</strong>
                            <div class="markers">
                              {release.active ? (
                                <span class="badge" data-variant="live">
                                  Live now
                                </span>
                              ) : null}
                            </div>
                            <small class="muted">
                              {new Date(release.createdAt).toLocaleString('en')}
                            </small>
                          </div>
                          {release.active ? null : (
                            <form
                              method="post"
                              action={`/actions/releases/${release.id}/activate`}
                              data-editor-submit
                            >
                              <input
                                type="hidden"
                                name="csrfToken"
                                value={input.session.csrfToken}
                              />
                              <PreviewPathInput value={input.previewPath} />
                              <button
                                class="btn"
                                data-variant="outline"
                                data-size="compact"
                                type="submit"
                                disabled={busy || !blog.hackmdVerifiedAt}
                                data-focus-key="restore-release"
                              >
                                Restore live
                              </button>
                            </form>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </details>
              ) : null}
            </div>
          </section>

          <details
            class="editor-disclosure danger-zone"
            data-disclosure-key="danger-zone"
            data-tab-panel="publish"
            open={Boolean(input.deletionError)}
          >
            <summary>
              <span>Danger zone</span>
            </summary>
            <div class="disclosure-body">
              <DeletionForms
                session={input.session}
                blog={blog}
                appHostname={input.appHostname}
                error={input.deletionError}
              />
            </div>
          </details>
        </section>
      </div>
    </>,
    input.session,
    true,
  );
}

export function deletionPage(
  session: AppSession,
  blog: BlogRecord,
  appHostname: string,
  error: DeletionError = 'cleanup',
) {
  return document(
    'Finish deletion',
    <section class="auth-shell card">
      <header>
        <h1>Finish removing your data</h1>
        <p>The public blog is already offline.</p>
      </header>
      <section>
        <DeletionForms session={session} blog={blog} appHostname={appHostname} error={error} />
      </section>
    </section>,
    session,
  );
}

export function operationPage(
  session: AppSession,
  operation: OperationRecord,
  backUrl: string,
  successUrl = '/editor',
) {
  const pending = operation.status === 'queued' || operation.status === 'running';
  const label = operationLabel(operation);
  return document(
    label,
    <section class="auth-shell card">
      <header>
        <h1>{label}</h1>
      </header>
      <section class="stack">
        <OperationOutput operation={operation} successUrl={successUrl} />
        {pending ? (
          <p>
            <a href={`/operations/${operation.id}`}>Refresh status</a>
          </p>
        ) : null}
        <p>
          <a href={backUrl}>
            {operation.status === 'failed' ? 'Go back and retry' : 'Back to editor'}
          </a>
        </p>
      </section>
    </section>,
    session,
    true,
  );
}

export interface ProfilePreviewView {
  name: string;
  state: 'ready' | 'pending' | 'failed' | 'limited';
  stage?: string | null;
  message?: string | null;
  frameUrl?: string;
  claimUrl: string;
}

/** vibelog.org/@name: the blog VibeLog would build from that HackMD user's public notes. */
export function profilePreviewPage(view: ProfilePreviewView, analytics?: AnalyticsDocumentConfig) {
  const handle = `@${view.name}`;
  const pending = view.state === 'pending';
  return document(
    `${handle} on VibeLog`,
    <section
      class="profile-preview"
      data-state={view.state}
      data-analytics-view={view.state === 'ready' ? 'preview_ready' : undefined}
    >
      <header class="profile-preview-bar">
        <p>
          A preview built from <a href={`https://hackmd.io/${handle}`}>{handle}</a>&rsquo;s public
          HackMD notes. Not published by the author.
        </p>
        <a class="btn" data-size="compact" href={view.claimUrl} data-analytics-event="claim_start">
          Make it yours
        </a>
      </header>
      {view.state === 'ready' && view.frameUrl ? (
        <iframe
          class="profile-preview-frame"
          src={view.frameUrl}
          title={`Blog preview for ${handle}`}
        ></iframe>
      ) : (
        <section class="profile-preview-status card" aria-live="polite">
          <h1>
            {pending
              ? `Building ${handle}`
              : view.state === 'limited'
                ? 'Too many new previews right now'
                : `Could not build ${handle}`}
          </h1>
          {pending ? (
            <>
              <progress aria-label="Building the preview"></progress>
              <p>{view.stage ?? 'Waiting to start'}</p>
            </>
          ) : (
            <p>
              {view.state === 'limited'
                ? 'Try again in a few minutes.'
                : (view.message ?? 'Try again later.')}
            </p>
          )}
        </section>
      )}
    </section>,
    undefined,
    false,
    analytics,
    { robots: 'noindex, nofollow', refreshSeconds: pending ? 3 : undefined },
  );
}

export interface ClaimView {
  name: string;
  /** verify: a new blog; confirm: an existing blog connected before verification existed. */
  state: 'verify' | 'confirm' | 'other-blog' | 'claimed';
  /** The viewer already has a blog, for example one connected to this name before verification. */
  hasBlog?: boolean;
  appHostname: string;
  handle?: string;
  language?: string;
  error?: string;
}

/** vibelog.org/@name/edit: prove the HackMD account is yours, then continue in the editor. */
export function claimPage(session: AppSession, view: ClaimView) {
  const handle = `@${view.name}`;
  const action = `/@${encodeURIComponent(view.name)}/edit`;
  return document(
    `Make ${handle} yours`,
    <section class="auth-shell card">
      <header>
        <h1>
          {view.state === 'verify'
            ? `Make ${handle} yours`
            : view.state === 'confirm'
              ? `Confirm ${handle} is yours`
              : view.state === 'claimed'
                ? `${handle} is already claimed`
                : 'You already have a blog'}
        </h1>
      </header>
      <section class="stack">
        {view.state === 'claimed' ? (
          <>
            <p>Another VibeLog writer proved they own this HackMD account.</p>
            {view.hasBlog ? (
              <>
                <p>
                  Your blog can no longer publish from it. Delete that blog in the editor to start
                  over with your own HackMD account.
                </p>
                <a class="btn" href="/editor">
                  Open your blog
                </a>
              </>
            ) : null}
          </>
        ) : view.state === 'other-blog' ? (
          <>
            <p>Each account has one blog. Open yours, or delete it there to start over.</p>
            <a class="btn" href="/editor">
              Open your blog
            </a>
          </>
        ) : (
          <>
            {view.error ? (
              <div id="claim-error" class="alert" data-variant="destructive" role="alert">
                <section>{view.error}</section>
              </div>
            ) : null}
            <ol class="claim-steps">
              <li>
                In HackMD, open{' '}
                <a href="https://hackmd.io/settings#api" target="_blank" rel="noreferrer">
                  Settings → API
                </a>{' '}
                and create a token. For a team, the team owner creates it.
              </li>
              <li>Paste it below. VibeLog uses it once and never stores it.</li>
              <li>Delete the token in HackMD afterwards.</li>
            </ol>
            <form class="stack" method="post" action={action}>
              <input type="hidden" name="csrfToken" value={session.csrfToken} />
              <div class="field">
                <label for="hackmdToken">HackMD API token for {handle}</label>
                <input
                  id="hackmdToken"
                  name="hackmdToken"
                  type="password"
                  required
                  minlength={8}
                  maxlength={512}
                  autocomplete="off"
                  spellcheck={false}
                  aria-describedby={view.error ? 'claim-error' : undefined}
                />
              </div>
              {view.state === 'verify' ? (
                <>
                  <div class="field">
                    <label for="username">Blog address</label>
                    <input
                      id="username"
                      name="username"
                      required
                      minlength={3}
                      maxlength={32}
                      pattern={'[a-z0-9](?:[a-z0-9\\-]{1,30}[a-z0-9])'}
                      value={view.handle ?? ''}
                      autocomplete="off"
                      autocapitalize="none"
                      spellcheck={false}
                      data-blog-handle
                      aria-describedby="blog-address-preview"
                    />
                    <p class="field-preview" id="blog-address-preview">
                      <span data-blog-hostname data-host-suffix={view.appHostname}>
                        {view.handle ?? 'your-name'}.{view.appHostname}
                      </span>
                    </p>
                  </div>
                  <BlogLanguageField
                    id="blogLanguage"
                    listId="language-suggestions"
                    value={view.language ?? 'en'}
                  />
                </>
              ) : null}
              <button class="btn" type="submit">
                {view.state === 'verify' ? 'Verify and open the editor' : 'Confirm and continue'}
              </button>
            </form>
          </>
        )}
      </section>
    </section>,
    session,
    true,
  );
}
