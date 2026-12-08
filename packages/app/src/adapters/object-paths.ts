/** Object paths and content types shared by the artifact stores. */
const MIME_TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  json: 'application/json',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  ico: 'image/x-icon',
  xml: 'application/xml; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  wasm: 'application/wasm',
};
/** A relative object path with `/` separators; refuses empty, `.` and `..` segments. */
export function cleanPath(path: string): string {
  const decoded = decodeURIComponent(path.replace(/^\/+/, '') || 'index.html').replaceAll(
    '\\',
    '/',
  );
  if (decoded.split('/').some((part) => !part || part === '.' || part === '..'))
    throw new Error('Unsafe object path');
  return decoded;
}
export function contentType(path: string): string {
  return MIME_TYPES[path.split('.').at(-1)?.toLowerCase() ?? ''] ?? 'application/octet-stream';
}
