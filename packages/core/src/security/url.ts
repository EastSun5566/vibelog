// Control characters and spaces, which browsers strip or ignore inside URL schemes.
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000- \u007f-\u009f]/u;
// oxlint-disable-next-line no-control-regex
const CONTROL_ALL = /[\u0000- \u007f-\u009f]/gu;

/** A site-root path such as `/blog/`: not protocol-relative, no backslashes or control characters. */
export function isSitePath(value: string): boolean {
  return (
    value.startsWith('/') &&
    !value.startsWith('//') &&
    !value.includes('\\') &&
    !CONTROL.test(value)
  );
}

/**
 * Links a design may write itself: site paths, fragments, `mailto:` and `https:` navigation.
 * Designs never load anything from another origin; links are followed only when clicked.
 */
export function isAllowedDesignHref(value: string): boolean {
  if (CONTROL.test(value)) return false;
  if (value.startsWith('#')) return true;
  if (isSitePath(value)) return true;
  return /^(?:https:\/\/[^/\\]|mailto:)/iu.test(value);
}

/** Any URL in a final document: no script-capable, data or local schemes. */
export function isSafeDocumentUrl(value: string): boolean {
  const compact = value.replace(CONTROL_ALL, '').toLowerCase();
  return !/^(?:javascript|vbscript|data|file|blob|filesystem):/u.test(compact);
}
