import type { AppSession } from './auth.js';
import type {
  BlogRecord,
  OperationRecord,
  PublishedReleaseRecord,
  SyncedPostSummary,
  V3DraftRecord,
} from './database.js';
import { blogStateVersion, canRecoverInitialSync } from './database.js';
import { syncOperationIntent } from './blog-sync.js';
import { operationLabel, operationMessage, operationProgress } from './operation-status.js';
import { calculatePublicationDiff } from './publication-diff.js';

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
            <a class="app-brand" href={session ? '/dashboard' : '/'}>
              <svg viewBox="0 0 128 128" width="28" height="28" aria-hidden="true">
                <path
                  fill="currentColor"
                  d="M64 34c-8 12-16 28-12 40 2 6 8 8 12 8s10-2 12-8c4-12-4-28-12-40Z"
                />
              </svg>
              <span>VibeLog</span>
            </a>
            <nav
              class="account-nav"
              aria-label={session ? 'Account' : 'Site'}
              data-signed-in={session ? 'true' : undefined}
            >
              <a class="btn guide-link" data-variant="ghost" data-size="compact" href="/guide">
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
                    Account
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
          <footer class="app-footer">
            <a href="/guide">Guide</a>
            <a href="https://github.com/EastSun5566/vibelog" target="_blank" rel="noreferrer">
              GitHub
            </a>
            {analytics ? (
              <button class="analytics-settings" type="button" data-analytics-settings hidden>
                Analytics settings
              </button>
            ) : null}
          </footer>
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

/** The landing page's sample blog, drawn in three of the Studio's themes. */
const LANDING_LOOKS = [
  { key: 'classic', label: 'Classic' },
  { key: 'paper', label: 'Paper' },
  { key: 'night', label: 'Night' },
] as const;

/** A small page drawn in one theme's colors and typeface (`.look[data-look]` in app.css). */
function LookPage(props: { title: string; posts: readonly { title: string; meta: string }[] }) {
  return (
    <div class="look-page" aria-hidden="true">
      <span class="look-title">{props.title}</span>
      {props.posts.map((post) => (
        <span class="look-post">
          <span class="look-post-title">{post.title}</span>
          <span class="look-meta">{post.meta}</span>
        </span>
      ))}
      <span class="look-link">All posts →</span>
    </div>
  );
}

const LANDING_POSTS = [
  { title: 'Why I write in public', meta: 'Dec 12 · 4 min read' },
  { title: 'A week with a paper notebook', meta: 'Nov 30 · 6 min read' },
];

export function landingPage(appHost: string, analytics?: AnalyticsDocumentConfig) {
  return document(
    'Publish your HackMD as a blog',
    <section class="landing">
      <header class="landing-hero">
        <h1>
          Keep writing in HackMD.
          <br />
          <em>Publish a real blog.</em>
        </h1>
        <p class="landing-intro">
          Your public HackMD notes become a blog with its own address, a look that fits them, search
          and an RSS feed. You keep writing where you already write.
        </p>
        <form class="landing-try" method="get" action="/try" role="search">
          <label for="landing-hackmd">See your notes as a blog</label>
          <div class="landing-try-row">
            <span class="landing-try-field">
              <span class="landing-try-prefix" aria-hidden="true">
                hackmd.io/@
              </span>
              <input
                id="landing-hackmd"
                name="hackmd"
                required
                maxlength={200}
                placeholder="you"
                autocomplete="off"
                autocapitalize="none"
                spellcheck={false}
                aria-describedby="landing-try-hint"
              />
            </span>
            <button class="btn" type="submit">
              Preview my blog
            </button>
          </div>
          <p class="landing-example" id="landing-try-hint">
            Or change the address yourself: <code>hackmd.io/@you</code>{' '}
            <span aria-hidden="true">→</span>
            <span class="visually-hidden">becomes</span> <code>{appHost}/@you</code>
          </p>
        </form>
      </header>

      <section class="landing-looks" aria-labelledby="landing-looks-title">
        <h2 id="landing-looks-title">One blog, your look</h2>
        <p>
          Pick a theme, a color and a typeface in the Studio, or describe a look to the AI. The AI
          changes the design, never your words.
        </p>
        <ul>
          {LANDING_LOOKS.map((look) => (
            <li>
              <figure class="look" data-look={look.key}>
                <LookPage title="Field notes" posts={LANDING_POSTS} />
                <figcaption>{look.label}</figcaption>
              </figure>
            </li>
          ))}
        </ul>
      </section>

      <section class="landing-steps" aria-labelledby="landing-steps-title">
        <h2 id="landing-steps-title">How it works</h2>
        <ol>
          <li>
            <strong>Preview</strong>
            <span>Type your HackMD name above and see your public notes as a blog.</span>
          </li>
          <li>
            <strong>Make it yours</strong>
            <span>
              Sign in, confirm the HackMD account is yours, and change the look if you like.
            </span>
          </li>
          <li>
            <strong>Publish</strong>
            <span>
              Your blog goes live at <code>you.{appHost}</code>. Publish again whenever you write.
            </span>
          </li>
        </ol>
        <p class="landing-cta">
          <a class="btn" href="/auth/login">
            Sign in to start
          </a>
          <a class="btn" data-variant="ghost" href="/guide">
            Read the guide
          </a>
        </p>
      </section>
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
    /** The link was asked for again: another one was sent, or it was too soon. */
    again?: 'sent' | 'wait' | undefined;
    /** Where the link went, while the browser still knows. */
    email?: string | undefined;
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
            <section>
              {input.email ? (
                <p>
                  We sent {input.again === 'sent' ? 'another' : 'a'} sign-in link to{' '}
                  <strong class="sent-to">{input.email}</strong>. It works for 10 minutes.
                </p>
              ) : (
                'The sign-in link works for 10 minutes.'
              )}
            </section>
          </div>
          <p class="muted">
            {input.again === 'wait'
              ? 'No new link was sent: it is one a minute, and three an hour. The last one still works.'
              : 'Nothing there after a minute? Look in your spam folder, or send it again.'}
          </p>
          {agentLogin ? (
            <p class="muted">
              Open the link to sign in, then approve your agent’s draft access. You can close this
              tab.
            </p>
          ) : null}
          {input.email ? (
            <form method="post" action="/auth/magic-link">
              <input type="hidden" name="returnTo" value={input.returnTo} />
              <input type="hidden" name="email" value={input.email} />
              <input type="hidden" name="again" value="1" />
              <button class="btn" data-variant="outline" type="submit">
                Send it again
              </button>
            </form>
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
  appHost: string,
  session?: AppSession,
  analytics?: AnalyticsDocumentConfig,
  agentPrompt?: string,
) {
  return document(
    'Guide',
    <article class="guide">
      <header>
        <h1>Publish a blog from HackMD</h1>
        <p>Preview your public HackMD notes, then claim the blog to edit and publish it.</p>
        {session ? <a href="/dashboard">Open dashboard</a> : null}
      </header>
      <section aria-labelledby="first-release">
        <h2 id="first-release">Publish your first blog</h2>
        <ol>
          <li>
            Replace <code>hackmd.io</code> with <code>{appHost}</code> in your public profile URL.
            For example, <code>hackmd.io/@you</code> becomes <code>{appHost}/@you</code>.
          </li>
          <li>
            Select <strong>Claim this blog</strong> and sign in. Use a HackMD API token to verify
            ownership and create a private draft.
          </li>
          <li>
            Choose which articles to include on the dashboard. Select <strong>Open Studio</strong>{' '}
            to change the look or ask AI to change it.
          </li>
          <li>
            Select <strong>Publish</strong>, in the Studio or on the dashboard, to make the blog
            public.
          </li>
        </ol>
        <p>VibeLog imports only public, published HackMD notes.</p>
      </section>
      <section aria-labelledby="updates">
        <h2 id="updates">Update or restore your blog</h2>
        <p>
          Write in HackMD, then open the dashboard. New and edited notes come into your private
          draft by themselves, and the dashboard lists what changed. Select{' '}
          <strong>Publish changes</strong> to update the public site. To look at HackMD again right
          away, select <strong>Sync now</strong>.
        </p>
        <p>
          To restore an earlier live version, open <strong>Releases</strong> on the dashboard and
          select <strong>Restore live</strong> next to that version. This keeps your current draft.
        </p>
      </section>
      <section aria-labelledby="blog-features">
        <h2 id="blog-features">Design and blog features</h2>
        <p>
          Public previews use the default design. After you claim the blog, use the Studio to edit
          the templates and styles or ask AI to change the design.
        </p>
        <p>
          Every published blog includes search, RSS, a sitemap, <code>llms.txt</code>, and a
          Markdown copy of each post.
        </p>
      </section>
      {agentPrompt ? (
        <section aria-labelledby="coding-agent">
          <h2 id="coding-agent">Use a coding agent</h2>
          <p>Give your coding agent this prompt to set up or update your blog.</p>
          {agentPromptEntry(agentPrompt, 'guide')}
        </section>
      ) : null}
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

/** The languages offered by name; a blog set to another tag (for example by an agent) keeps it. */
const LANGUAGES: readonly (readonly [tag: string, name: string])[] = [
  ['en', 'English'],
  ['en-US', 'English (US)'],
  ['en-GB', 'English (UK)'],
  ['zh-Hant', '繁體中文'],
  ['zh-Hans', '简体中文'],
  ['ja', '日本語'],
  ['ko', '한국어'],
  ['es', 'Español'],
  ['fr', 'Français'],
  ['de', 'Deutsch'],
  ['pt-BR', 'Português (Brasil)'],
  ['it', 'Italiano'],
];

function BlogLanguageField({ value, id }: { value: string; id: string }) {
  const known = LANGUAGES.some(([tag]) => tag === value);
  return (
    <div class="field">
      <label for={id}>Blog language</label>
      <select id={id} name="language" required>
        {known ? null : (
          <option value={value} selected>
            {value}
          </option>
        )}
        {LANGUAGES.map(([tag, name]) => (
          <option value={tag} lang={tag} selected={tag === value}>
            {name}
          </option>
        ))}
      </select>
    </div>
  );
}

function deletionErrorMessage(error?: DeletionError): string | null {
  if (error === 'confirmation') return 'Confirmation did not match. Nothing was deleted.';
  if (error === 'busy') return 'Wait for the current operation to finish, then try again.';
  if (error === 'cleanup') return 'Deletion could not finish. Retry to remove the remaining data.';
  return null;
}

export function DeletionForms({
  session,
  blog,
  appHostname,
  error,
}: {
  session: AppSession;
  /** With its host name, for the blog's own delete form. */
  blog?: BlogRecord | null;
  appHostname?: string;
  error?: DeletionError;
}) {
  const hostname = blog && appHostname ? `${blog.username}.${appHostname}` : null;
  const message = deletionErrorMessage(error);
  return (
    <div class="deletion-actions">
      {message ? (
        <div class="alert" data-variant="destructive" role="alert">
          <section>{message}</section>
        </div>
      ) : null}
      {hostname ? (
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
  appOrigin: URL,
  options: { deleted?: boolean; deletionError?: DeletionError } = {},
) {
  const failed = blog?.state === 'failed' ? blog.lastError : null;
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
            data-success-url="/dashboard"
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
                readonly={!canRecoverInitialSync(blog)}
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
                <span data-blog-hostname data-host-suffix={appOrigin.host}>
                  {blog.username}.{appOrigin.host}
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
            <BlogLanguageField id="blogLanguage" value={blog.language} />
            <button class="btn" type="submit">
              Try again
            </button>
            <OperationOutput />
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
                hackmd.io/@you becomes {appOrigin.host}/@you
              </p>
            </div>
            <button class="btn" type="submit">
              Continue
            </button>
          </form>
        )}
        {blog ? (
          <details
            class="editor-disclosure danger-zone"
            data-disclosure-key="danger-zone"
            open={Boolean(options.deletionError)}
          >
            <summary>
              <span>Delete</span>
              <small>Blog or account</small>
            </summary>
            <div class="disclosure-body">
              <DeletionForms
                session={session}
                blog={blog}
                appHostname={appOrigin.hostname}
                error={options.deletionError}
              />
            </div>
          </details>
        ) : null}
      </section>
    </section>,
    session,
    true,
  );
}

interface DashboardPageInput {
  session: AppSession;
  blog: BlogRecord;
  draft: V3DraftRecord | null;
  published: PublishedReleaseRecord | null;
  releases: PublishedReleaseRecord[];
  publicUrl: string;
  appOrigin: URL;
  operation?: OperationRecord | null;
  deletionError?: DeletionError;
  agentPrompt?: string;
}

function isUpdatedOnAnotherUtcDate(publishedAt: string, updatedAt?: string): updatedAt is string {
  return Boolean(
    updatedAt &&
    Date.parse(updatedAt) > Date.parse(publishedAt) &&
    updatedAt.slice(0, 10) !== publishedAt.slice(0, 10),
  );
}

/** "3 min ago", "yesterday", "Mar 4": the dashboard says when, the tooltip says exactly when. */
function RelativeTime({ value, now = Date.now() }: { value: string; now?: number }) {
  const minutes = Math.round((now - Date.parse(value)) / 60_000);
  const hours = Math.round(minutes / 60);
  const days = Math.round(hours / 24);
  const text =
    minutes < 1
      ? 'just now'
      : minutes < 60
        ? `${String(minutes)} min ago`
        : hours < 24
          ? `${String(hours)} ${hours === 1 ? 'hour' : 'hours'} ago`
          : days === 1
            ? 'yesterday'
            : days < 14
              ? `${String(days)} days ago`
              : new Date(value).toLocaleDateString('en', {
                  month: 'short',
                  day: 'numeric',
                  year: days > 300 ? 'numeric' : undefined,
                });
  return (
    <time datetime={value} title={new Date(value).toLocaleString('en')}>
      {text}
    </time>
  );
}

function titlesOf(posts: SyncedPostSummary[]): string {
  const shown = posts.slice(0, 2).map((post) => post.title);
  const more = posts.length - shown.length;
  return more > 0 ? `${shown.join(', ')} and ${String(more)} more` : shown.join(', ');
}

/** What publishing would change on the live site, in a few plain lines. */
function ChangeSummary({
  blog,
  draft,
  published,
}: {
  blog: BlogRecord;
  draft: V3DraftRecord | null;
  published: PublishedReleaseRecord;
}) {
  const diff = calculatePublicationDiff(blog, draft, published);
  const lines: { label: string; detail?: string }[] = [];
  if (diff.added.length)
    lines.push({ label: `${String(diff.added.length)} new`, detail: titlesOf(diff.added) });
  if (diff.updated.length)
    lines.push({ label: `${String(diff.updated.length)} updated`, detail: titlesOf(diff.updated) });
  if (diff.removed.length)
    lines.push({ label: `${String(diff.removed.length)} removed`, detail: titlesOf(diff.removed) });
  if (diff.identityChanges.length)
    lines.push({ label: 'Blog details', detail: diff.identityChanges.join(', ') });
  if (diff.themeChanged) lines.push({ label: 'Design', detail: draftDesignLabel(draft) });
  if (diff.rebuilt) lines.push({ label: 'Rebuilt', detail: 'imported again from HackMD' });
  if (lines.length === 0) return <p>Your draft differs from the live site.</p>;
  return (
    <>
      <p>Since you last published:</p>
      <ul class="change-list">
        {lines.map((line) => (
          <li>
            <strong>{line.label}</strong>
            {line.detail ? <span> · {line.detail}</span> : null}
          </li>
        ))}
      </ul>
    </>
  );
}

/** Titles the Articles card shows, about as tall as the picture of the design beside it. */
const DASHBOARD_TITLES = 5;

export function dashboardPage(input: DashboardPageInput) {
  const { blog, draft, published, releases } = input;
  const busy = Boolean(
    input.operation &&
    (input.operation.status === 'queued' || input.operation.status === 'running'),
  );
  const draftReady = Boolean(draft?.contentSnapshotId && draft.designRevisionId);
  const hasChanges =
    !published ||
    published.contentSnapshotId !== (draft?.contentSnapshotId ?? null) ||
    published.designRevisionV3Id !== (draft?.designRevisionId ?? null);
  const state = !published ? 'draft' : hasChanges ? 'changes' : 'live';
  const stateLabel = { draft: 'Draft', changes: 'Unpublished changes', live: 'Live' }[state];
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
  const generationOperation =
    input.operation?.type === 'design_generation' ? input.operation : undefined;
  const publishOperation = input.operation?.type === 'publish' ? input.operation : undefined;
  const includedPosts = blog.contentManifest?.filter((post) => post.included).length ?? 0;
  const title = blog.title ?? blog.username;
  const address = `${blog.username}.${input.appOrigin.host}`;
  const liveLink = published ? (
    <a
      class="btn"
      data-variant={hasChanges ? 'outline' : undefined}
      href={input.publicUrl}
      target="_blank"
      rel="noreferrer"
      data-focus-key={hasChanges ? undefined : 'publish'}
    >
      View live site <span aria-hidden="true">↗</span>
    </a>
  ) : null;

  return document(
    'Your blog',
    <>
      <p class="visually-hidden" aria-live="polite" data-page-status></p>
      <div class="dashboard" data-editor-root>
        <section
          class="workflow-section card dashboard-hero"
          id="publish"
          aria-labelledby="publish-title"
          data-publication-state={state}
        >
          <span class="blog-mark" aria-hidden="true">
            {Array.from(title)[0]?.toUpperCase()}
          </span>
          <div class="hero-body">
            <div class="hero-title-row">
              <h1 class="workspace-title">{title}</h1>
              <span class="status-chip" data-state={state}>
                {stateLabel}
              </span>
            </div>
            <h2 id="publish-title" class="visually-hidden">
              Publishing
            </h2>
            <p class="publish-destination">
              {published ? (
                <a href={input.publicUrl} target="_blank" rel="noreferrer">
                  {address}
                </a>
              ) : (
                address
              )}
            </p>
            <div class="hero-summary">
              {state === 'draft' ? (
                <p>
                  {draftReady
                    ? 'Your blog is ready. Nobody can see it until you publish.'
                    : 'Sync your HackMD articles to build the first draft.'}
                </p>
              ) : null}
              {state === 'changes' && published ? (
                <ChangeSummary blog={blog} draft={draft} published={published} />
              ) : null}
              {state === 'live' && published ? (
                <p>
                  Everything you see here is live. Published{' '}
                  <RelativeTime value={published.createdAt} />.
                </p>
              ) : null}
            </div>
            {blog.lastError ? (
              <div class="alert" data-variant="destructive" role="alert">
                <section>{blog.lastError}</section>
              </div>
            ) : null}
            {blog.hackmdVerifiedAt || !hasChanges ? null : (
              <div class="alert" role="status">
                <section>
                  Confirm your HackMD account to publish.{' '}
                  <a href={`/@${encodeURIComponent(blog.hackmdUsername)}/edit`}>
                    Confirm @{blog.hackmdUsername}
                  </a>
                </section>
              </div>
            )}
            {hasChanges ? (
              <form class="hero-actions" method="post" action="/actions/publish" data-operation>
                <input type="hidden" name="csrfToken" value={input.session.csrfToken} />
                <input type="hidden" name="expectedLiveId" value={published?.id ?? ''} />
                <button
                  class="btn"
                  data-variant="publish"
                  type="submit"
                  data-publish-button
                  data-focus-key="publish"
                  disabled={!blog.hackmdVerifiedAt || !draftReady || busy}
                >
                  {published ? 'Publish changes' : 'Publish'}
                </button>
                {liveLink}
                <OperationOutput operation={publishOperation} />
              </form>
            ) : (
              <div class="hero-actions">{liveLink}</div>
            )}
          </div>
        </section>

        <div class="dashboard-grid">
          <section class="workflow-section card panel" id="design" aria-labelledby="design-title">
            <h2 id="design-title">Look &amp; feel</h2>
            {draftReady ? (
              // A picture of the draft's home page. Keyboards and screen readers have the button.
              <div class="design-preview" aria-hidden="true">
                <iframe
                  src="/dashboard/preview"
                  title="Your blog's home page"
                  sandbox="allow-scripts"
                  referrerpolicy="no-referrer"
                  loading="lazy"
                  tabindex={-1}
                ></iframe>
                <a href="/studio/" tabindex={-1}></a>
              </div>
            ) : null}
            <div class="panel-body">
              <strong>{draftDesignLabel(draft)}</strong>
              <p class="muted">
                {draft?.design ? (
                  <>
                    Saved <RelativeTime value={draft.design.createdAt} />.{' '}
                  </>
                ) : null}
                Pick a look, or ask AI for a new one.
              </p>
            </div>
            <div class="panel-actions">
              <a class="btn" data-variant="outline" href="/studio/" data-focus-key="studio">
                Open Studio
              </a>
            </div>
            {generationOperation ? <OperationOutput operation={generationOperation} /> : null}
          </section>

          <section class="workflow-section card panel" id="content" aria-labelledby="content-title">
            <h2 id="content-title">Articles</h2>
            <div class="panel-body">
              <strong>
                {blog.contentManifest
                  ? `${String(includedPosts)} of ${String(blog.contentManifest.length)} included`
                  : 'Not synced yet'}
              </strong>
              <p class="muted">
                From{' '}
                <a
                  href={`https://hackmd.io/@${encodeURIComponent(blog.hackmdUsername)}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  @{blog.hackmdUsername} on HackMD
                </a>
                {blog.lastSyncedAt ? (
                  <>
                    {' · '}
                    <span data-synced>
                      synced <RelativeTime value={blog.lastSyncedAt} />
                    </span>
                    <span data-check-note></span>
                  </>
                ) : null}
              </p>
            </div>
            {includedPosts > 0 ? (
              <ul class="article-titles">
                {blog.contentManifest
                  ?.filter((post) => post.included)
                  .slice(0, DASHBOARD_TITLES)
                  .map((post) => (
                    <li>{post.title}</li>
                  ))}
                {includedPosts > DASHBOARD_TITLES ? (
                  <li class="muted">and {includedPosts - DASHBOARD_TITLES} more</li>
                ) : null}
              </ul>
            ) : null}
            <form
              class="panel-actions"
              method="post"
              action="/actions/blog/sync"
              data-operation
              data-auto-check={
                blog.sourceArtifactId && !busy && !blog.lastError
                  ? '/actions/blog/check'
                  : undefined
              }
              aria-busy={contentOperation ? 'true' : undefined}
            >
              <input type="hidden" name="csrfToken" value={input.session.csrfToken} />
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
            {blog.contentManifest ? (
              <details class="editor-disclosure" data-disclosure-key="articles">
                <summary>
                  <span>Choose articles</span>
                </summary>
                <div class="disclosure-body">
                  <form
                    method="post"
                    action="/actions/blog/selection"
                    data-operation
                    aria-busy={selectionOperation ? 'true' : undefined}
                  >
                    <input type="hidden" name="csrfToken" value={input.session.csrfToken} />
                    <input
                      type="hidden"
                      name="listed"
                      value={blog.contentManifest.map((post) => post.slug).join(',')}
                    />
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
          </section>
        </div>

        <div class="card dashboard-more">
          <details class="editor-disclosure" data-disclosure-key="blog-details">
            <summary>
              <span>Blog details</span>
              <small>Title, description, language</small>
            </summary>
            <div class="disclosure-body">
              <form
                method="post"
                action="/actions/blog/identity"
                data-operation
                aria-busy={identityOperation ? 'true' : undefined}
              >
                <input type="hidden" name="csrfToken" value={input.session.csrfToken} />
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
                <BlogLanguageField id="editorBlogLanguage" value={blog.language} />
                <button class="btn" type="submit" disabled={busy} data-focus-key="identity">
                  Save blog details
                </button>
                <OperationOutput operation={identityOperation} />
              </form>
            </div>
          </details>

          {published ? (
            <details class="editor-disclosure" data-disclosure-key="release-history">
              <summary>
                <span>Releases</span>
                <small>History, restore, download</small>
              </summary>
              <div class="disclosure-body">
                <div class="revision-list">
                  {releases.map((release) => (
                    <div class="revision">
                      <div>
                        <strong>{releaseLabel(release)}</strong>
                        <div class="markers">
                          {release.active ? (
                            <span class="badge" data-variant="live">
                              Live now
                            </span>
                          ) : null}
                        </div>
                        <small class="muted">
                          <RelativeTime value={release.createdAt} />
                        </small>
                      </div>
                      {release.active ? null : (
                        <form method="post" action={`/actions/releases/${release.id}/activate`}>
                          <input type="hidden" name="csrfToken" value={input.session.csrfToken} />
                          <input type="hidden" name="expectedLiveId" value={published.id} />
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
                  ))}
                </div>
                <a
                  class="btn export-link"
                  data-variant="outline"
                  data-size="compact"
                  href="/api/export"
                >
                  Download site ZIP
                </a>
              </div>
            </details>
          ) : null}

          {input.agentPrompt ? agentPromptEntry(input.agentPrompt, 'editor') : null}

          <details
            class="editor-disclosure danger-zone"
            data-disclosure-key="danger-zone"
            open={Boolean(input.deletionError)}
          >
            <summary>
              <span>Delete</span>
              <small>Blog or account</small>
            </summary>
            <div class="disclosure-body">
              <DeletionForms
                session={input.session}
                blog={blog}
                appHostname={input.appOrigin.hostname}
                error={input.deletionError}
              />
            </div>
          </details>
        </div>
      </div>
    </>,
    input.session,
    true,
  );
}

/** How the dashboard names the draft design. */
function draftDesignLabel(draft: V3DraftRecord | null): string {
  const design = draft?.design;
  if (!design || design.source === 'system') return 'Default design';
  if (design.source === 'ai') return design.prompt ? `AI design: ${design.prompt}` : 'AI design';
  if (design.source === 'agent') return 'Design from your coding agent';
  return 'Your design';
}

function releaseLabel(release: PublishedReleaseRecord): string {
  return release.fileCount ? `Release · ${String(release.fileCount)} files` : 'Release';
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

/** What building a new blog does, one step for each value of the sync's progress. */
const SETUP_STEPS = [
  'Reading your HackMD notes',
  'Preparing your posts',
  'Putting your blog together',
] as const;

function SetupSteps({ operation }: { operation: OperationRecord }) {
  const progress = operationProgress(operation);
  const value = progress.kind === 'determinate' ? progress.value : 0;
  return (
    <ol class="setup-steps" data-setup-steps>
      {SETUP_STEPS.map((step, index) => (
        <li data-state={index < value ? 'done' : index === value ? 'current' : 'todo'}>{step}</li>
      ))}
    </ol>
  );
}

export function operationPage(
  session: AppSession,
  operation: OperationRecord,
  options: {
    /** The sync that builds a new blog, which the writer waits for. */
    building: boolean;
    backUrl: string;
    successUrl: string;
  },
) {
  const pending = operation.status === 'queued' || operation.status === 'running';
  const label = !options.building
    ? operationLabel(operation)
    : operation.status === 'succeeded'
      ? 'Your blog is ready'
      : operation.status === 'failed'
        ? 'Your blog is not ready yet'
        : 'Getting your blog ready';
  return document(
    label,
    <section class="auth-shell card">
      <header>
        <h1>{label}</h1>
      </header>
      <section class="stack">
        {options.building && operation.status !== 'succeeded' ? (
          <SetupSteps operation={operation} />
        ) : null}
        <OperationOutput operation={operation} successUrl={options.successUrl} />
        {pending ? (
          <>
            <p class="muted operation-next">
              {options.building
                ? 'Your blog opens here by itself when it is done. Nobody else can see it until you publish.'
                : 'The dashboard opens by itself when this is done.'}
            </p>
            <noscript>
              <a href={`/operations/${operation.id}`}>Refresh</a>
            </noscript>
          </>
        ) : null}
        {/* The page's script can learn of a failure after the page was made: CSS shows this then. */}
        <a class="btn operation-retry" href={options.backUrl}>
          Go back and try again
        </a>
        {operation.status === 'succeeded' ? (
          <a class="btn" href={options.successUrl}>
            {options.building ? 'See your blog' : 'Back to the dashboard'}
          </a>
        ) : null}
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
          Preview of <a href={`https://hackmd.io/${handle}`}>{handle}</a>&rsquo;s public HackMD
          notes, not published yet.
        </p>
        <a class="btn" data-size="compact" href={view.claimUrl} data-analytics-event="claim_start">
          Claim this blog
        </a>
      </header>
      {view.state === 'ready' && view.frameUrl ? (
        <iframe
          class="profile-preview-frame"
          src={view.frameUrl}
          title={`Blog preview for ${handle}`}
        ></iframe>
      ) : (
        <section class="profile-preview-status" aria-live="polite">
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
              <p>{view.stage ?? 'Waiting to start'}. This page updates automatically.</p>
            </>
          ) : (
            <p>
              {view.state === 'limited'
                ? 'Try opening this preview again later.'
                : (view.message ??
                  'Check that the HackMD profile has public, published notes and try again later.')}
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
  appHost: string;
  handle?: string;
  language?: string;
  error?: string;
}

/** vibelog.org/@name/edit: prove the HackMD account is yours, then continue in the editor. */
export function claimPage(session: AppSession, view: ClaimView) {
  const handle = `@${view.name}`;
  const action = `/@${encodeURIComponent(view.name)}/edit`;
  return document(
    `Claim ${handle}`,
    <section class="auth-shell claim-shell">
      <header>
        <h1>
          {view.state === 'verify'
            ? `Claim ${handle}`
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
                <a class="btn" href="/dashboard">
                  Open your blog
                </a>
              </>
            ) : null}
          </>
        ) : view.state === 'other-blog' ? (
          <>
            <p>Each account has one blog. Open yours, or delete it there to start over.</p>
            <a class="btn" href="/dashboard">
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
                  aria-describedby={
                    view.error ? 'hackmd-token-help claim-error' : 'hackmd-token-help'
                  }
                />
                <p id="hackmd-token-help">
                  Create a token in{' '}
                  <a href="https://hackmd.io/settings#api" target="_blank" rel="noreferrer">
                    HackMD API settings
                  </a>{' '}
                  and paste it here. For a team, ask its owner to claim the blog. VibeLog uses the
                  token to verify ownership without storing it. Delete it in HackMD after
                  verification.
                </p>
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
                      <span data-blog-hostname data-host-suffix={view.appHost}>
                        {view.handle ?? 'your-name'}.{view.appHost}
                      </span>
                    </p>
                  </div>
                  <BlogLanguageField id="blogLanguage" value={view.language ?? 'en'} />
                </>
              ) : null}
              <button class="btn" type="submit">
                {view.state === 'verify' ? 'Verify and create a draft' : 'Verify HackMD account'}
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
