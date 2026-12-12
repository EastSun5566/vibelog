/**
 * Platform styles every page gets before the design's theme: syntax colors, math, code-line
 * features and accessibility helpers. Designs restyle all of it; none of it is required.
 *
 * A code block's syntax colors and background follow its `color-scheme`: light, or dark when the
 * page is dark. The scheme rules have no specificity, so `.vibe-code { color-scheme: dark }` in a
 * design gives code blocks the dark syntax theme on any page.
 */
export const PLATFORM_CSS = `
.vibe-skip-link{position:absolute;inset-inline-start:-9999px}
.vibe-skip-link:focus{inset-inline-start:1rem;inset-block-start:1rem;z-index:100}
.visually-hidden{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
:where(.vibe-code){color-scheme:light}
.vibe-code{color:light-dark(var(--shiki-light),var(--shiki-dark));background-color:light-dark(var(--shiki-light-bg),var(--shiki-dark-bg));overflow-x:auto}
.vibe-code span{color:light-dark(var(--shiki-light),var(--shiki-dark))}
.vibe-code.wrap-code{white-space:pre-wrap;overflow-wrap:anywhere}
.vibe-code .line.highlighted{background:color-mix(in srgb,currentColor 12%,transparent)}
.vibe-code.has-line-numbers .line::before{content:attr(data-line-number);display:inline-block;width:2.5em;margin-inline-end:1em;text-align:end;opacity:.6;user-select:none}
@media (prefers-color-scheme:dark){:where(:root:not([data-theme=light]) .vibe-code){color-scheme:dark}}
:where(:root[data-theme=dark] .vibe-code){color-scheme:dark}
.vibe-post-content math[display=block]{display:block;overflow-x:auto;margin-block:1em}
.vibe-post-content img{max-width:100%;height:auto}
.vibe-post-content table{display:block;overflow-x:auto}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;scroll-behavior:auto!important}}
`.trim();

export const PLATFORM_CSS_PATH = '/assets/vibe.css';
export const SYNTAX_CSS_PATH = '/assets/syntax.css';
export const SEARCH_ASSETS = {
  stylesheet: '/pagefind/pagefind-component-ui.css',
  script: '/pagefind/pagefind-component-ui.js',
} as const;
