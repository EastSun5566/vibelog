// Bundles the Studio client (React and CodeMirror) for the browser.
// Usage: node scripts/build-client.ts [--minify]
import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { build } from 'esbuild';

const root = join(import.meta.dirname, '..');
const out = join(root, 'dist', 'client');
await mkdir(out, { recursive: true });
await Promise.all([
  build({
    entryPoints: [join(root, 'src', 'client', 'main.tsx')],
    outfile: join(out, 'studio.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    jsx: 'automatic',
    minify: process.argv.includes('--minify'),
    define: { 'process.env.NODE_ENV': '"production"' },
    legalComments: 'linked',
  }),
  copyFile(join(root, 'src', 'client', 'studio.css'), join(out, 'studio.css')),
]);
