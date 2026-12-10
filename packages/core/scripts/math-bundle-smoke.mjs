// Executed with node --input-type=module --eval in an isolated process.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const core = process.argv[1] ?? import.meta.resolve('@vibelog/core');
const require = createRequire(core);
const resolve = (/** @type {string} */ name) => pathToFileURL(require.resolve(name)).href;
const [{ unified }, { default: remarkParse }, { default: remarkRehype }, { default: rehypeStringify }] = await Promise.all([
  /** @type {Promise<typeof import('unified')>} */ (import(resolve('unified'))),
  /** @type {Promise<typeof import('remark-parse')>} */ (import(resolve('remark-parse'))),
  /** @type {Promise<typeof import('remark-rehype')>} */ (import(resolve('remark-rehype'))),
  /** @type {Promise<typeof import('rehype-stringify')>} */ (import(resolve('rehype-stringify'))),
]);
const { remarkMath, rehypeKatex } = /** @type {typeof import('../src/content/math-plugins.js')} */ (await import(new URL('./content/math-plugins.js', core).href));
const dependencies = /** @type {{name: string, version: string}[]} */ (JSON.parse(readFileSync(new URL('./content/math-plugins.json', core), 'utf8')));
assert.deepEqual(dependencies.filter((pkg) => pkg.name === 'katex').map((pkg) => pkg.version), ['0.18.2']);
assert(!JSON.stringify(dependencies).includes('node_modules'));
/** @param {string} markdown @param {{trust?: boolean}} options */
const render = async (markdown, options = {}) =>
  String(await unified().use(remarkParse).use(remarkMath).use(remarkRehype).use(rehypeKatex, Object.assign(options, { output: 'mathml', strict: 'ignore', throwOnError: false })).use(rehypeStringify).process(markdown));
for (const markdown of ['$E=mc^2$', '$$\nE=mc^2\n$$', '```math\nE=mc^2\n```']) assert((await render(markdown, { trust: false })).includes('<math'));
assert((await render('$\\broken{$', { trust: false })).includes('katex-error'));
const dangerous = ['$\\href{https://example.com/probe}{probe}$', '$\\href{javascript:alert(1)}{probe}$', '$\\includegraphics{https://example.com/probe.png}$'];
Object.defineProperty(Object.prototype, 'trust', { value: true, writable: true, configurable: true });
try {
  for (const options of [{}, { trust: false }, /** @type {{trust?: boolean}} */ (Object.create({ trust: true }))]) {
    for (const markdown of dangerous) assert(!/(?:href|src)=["']/.test(await render(markdown, options)), 'Inherited options enabled an untrusted link/resource');
  }
} finally { delete Object.prototype.trust; }
console.log('Embedded KaTeX 0.18.2: MathML, fallback and untrusted/inherited options passed.');
