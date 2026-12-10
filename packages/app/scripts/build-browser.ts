import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const minify = process.argv.includes('--minify');
const shared = {
  bundle: true,
  format: 'esm' as const,
  minify,
  platform: 'browser' as const,
  target: 'es2022',
};

// Newsreader is OFL-1.1; keep its license next to the redistributed files.
const fontPackage = dirname(
  fileURLToPath(import.meta.resolve('@fontsource-variable/newsreader/package.json')),
);
const copyFonts = async () => {
  await mkdir('dist/assets/fonts', { recursive: true });
  await Promise.all([
    ...['newsreader-latin-wght-normal.woff2', 'newsreader-latin-wght-italic.woff2'].map((file) =>
      copyFile(join(fontPackage, 'files', file), join('dist/assets/fonts', file)),
    ),
    copyFile(join(fontPackage, 'LICENSE'), 'dist/assets/fonts/LICENSE'),
  ]);
};

// The Studio client (React and CodeMirror); `createStudioApp` serves it from dist/studio-client.
const buildStudio = async () => {
  await mkdir('dist/studio-client', { recursive: true });
  await Promise.all([
    build({
      ...shared,
      entryPoints: ['src/studio-client/main.tsx'],
      outfile: 'dist/studio-client/studio.js',
      // Its own tsconfig: the app's sets jsxImportSource to hono/jsx, which esbuild would pick up.
      tsconfig: 'tsconfig.studio-client.json',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
      legalComments: 'linked',
    }),
    copyFile('src/studio-client/studio.css', 'dist/studio-client/studio.css'),
  ]);
};

await Promise.all([
  build({ ...shared, entryPoints: ['src/browser/main.ts'], outfile: 'dist/assets/client.js' }),
  build({
    ...shared,
    entryPoints: ['src/browser/analytics.ts'],
    outfile: 'dist/assets/analytics.js',
  }),
  copyFonts(),
  buildStudio(),
]);
