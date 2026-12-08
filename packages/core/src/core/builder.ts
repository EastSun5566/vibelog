import { createHash, randomUUID } from 'node:crypto';
import {
  join,
  resolve,
  dirname,
  basename,
  isAbsolute,
  relative,
  sep,
  parse as parsePath,
} from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, fork } from 'node:child_process';
import type { RenderOptions, RenderMessage } from './render-worker.js';
import fs from 'fs-extra';

import { ContentSourceName } from '../consts.js';
import { compileDesignCss } from '../design/compile-css-v2.js';
import { structuralDesignV2 } from '../design/impact-v2.js';
import { resolveHomeComposition, type ResolvablePost } from '../design/resolve-v2.js';
import { validateBlogDesignSpecV2, type BlogDesignSpecV2 } from '../design/schema-v2.js';
import type { SourceSnapshotV1 } from '../design/types.js';
import { validateSourceSnapshot } from '../design/validate.js';
import { logger } from './logger.js';
import { parseFrontMatter } from './frontmatter.js';
import type { ContentSource } from '../types.js';
import {
  normalizeSourcePosts,
  summarizeSource,
  validateAuthor,
  writeSourceContent,
} from './source-snapshot.js';
import type { BuildContentSummary } from './source-snapshot.js';
export type { BuildContentSummary, BuildPostSummary, BuildPostTag } from './source-snapshot.js';
import { loadConfig } from './config.js';
import { rendererFingerprint, templateFingerprint } from './build-fingerprints.js';

export const TEMPLATE_VERSION = 18;
export const SEARCH_SCHEMA_VERSION = 3;
export function searchIndexIdentity(sourceArtifactId: string, site: string): string {
  return createHash('sha256')
    .update(sourceArtifactId)
    .update('\0')
    .update(new URL(site).origin)
    .update('\0')
    .update(String(SEARCH_SCHEMA_VERSION))
    .update('\0')
    .update(rendererFingerprint)
    .digest('hex');
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, child]) => child !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonical(child)]),
    );
  return value;
}
export function structuralBuildIdentity(
  sourceArtifactId: string,
  design: BlogDesignSpecV2,
  site: string,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        canonical({
          sourceArtifactId,
          design: validateBlogDesignSpecV2(design),
          site: new URL(site).origin,
          templateVersion: TEMPLATE_VERSION,
          searchSchemaVersion: SEARCH_SCHEMA_VERSION,
          rendererFingerprint,
        }),
      ),
    )
    .digest('hex');
}
/** Identifies a build's HTML and assets; presentation-only design edits keep it unchanged. */
export function contentBuildIdentity(
  sourceArtifactId: string,
  design: BlogDesignSpecV2,
  site: string,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        canonical({
          sourceArtifactId,
          structure: structuralDesignV2(validateBlogDesignSpecV2(design)),
          site: new URL(site).origin,
          templateVersion: TEMPLATE_VERSION,
          searchSchemaVersion: SEARCH_SCHEMA_VERSION,
          rendererFingerprint,
        }),
      ),
    )
    .digest('hex');
}

function isPathInside(root: string, target: string): boolean {
  const pathFromRoot = relative(root, target);
  return (
    pathFromRoot !== '' &&
    !pathFromRoot.startsWith(`..${sep}`) &&
    pathFromRoot !== '..' &&
    !isAbsolute(pathFromRoot)
  );
}

async function findTemplateDir() {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const templateDir = resolve(
    currentDir,
    basename(currentDir) === 'dist' ? '..' : '../..',
    'template',
  );
  if (!(await fs.exists(templateDir))) {
    throw new Error(`Template directory not found: ${templateDir}`);
  }

  return templateDir;
}

export interface DevBuilderOptions {
  root: string;
  contentSource: ContentSource;
  baseDir?: string;
}
export class DevBuilder {
  readonly root: string;
  readonly vibelogDir: string;
  readonly contentSource: ContentSource;

  constructor({ root, contentSource, baseDir = process.cwd() }: DevBuilderOptions) {
    this.root = resolve(baseDir, root);
    this.vibelogDir = resolve(this.root, '.vibelog');
    this.contentSource = contentSource;
  }

  private async ensurePackagedRuntime(directory: string): Promise<void> {
    const currentDir = dirname(fileURLToPath(import.meta.url));
    const packageRoot =
      basename(currentDir) === 'dist' ? dirname(currentDir) : resolve(currentDir, '../..');
    const directNodeModules = join(packageRoot, 'node_modules');
    const runtimeNodeModules = (await fs.exists(join(directNodeModules, '@astrojs', 'rss')))
      ? directNodeModules
      : resolve(packageRoot, '../..');
    for (const requiredPackage of [
      join('astro', 'package.json'),
      join('@astrojs', 'rss', 'package.json'),
    ]) {
      if (!(await fs.exists(join(runtimeNodeModules, requiredPackage)))) {
        throw new Error(`Packaged template runtime is incomplete: ${requiredPackage}`);
      }
    }
    const runtimeLink = join(directory, 'node_modules');
    if (!(await fs.exists(runtimeLink))) {
      await fs.ensureSymlink(runtimeNodeModules, runtimeLink, 'junction');
    }
  }

  private async initVibelogDir({ installDependencies }: { installDependencies: boolean }) {
    const templateDir = await findTemplateDir();
    await fs.ensureDir(this.root);
    const stagingDir = join(this.root, `.vibelog-staging-${randomUUID()}`);
    const backupDir = join(this.root, `.vibelog-backup-${randomUUID()}`);
    await fs.copy(templateDir, stagingDir);

    await fs.writeJson(join(stagingDir, '.vibelog-state.json'), {
      templateVersion: TEMPLATE_VERSION,
      templateFingerprint,
      rendererFingerprint,
    });

    if (installDependencies) {
      logger.info('Installing template dependencies...');
      execFileSync('npm', ['install', '--no-audit', '--no-fund'], {
        cwd: stagingDir,
        stdio: 'inherit',
        timeout: 5 * 60 * 1000,
      });
      logger.info('Template dependencies installed successfully');
    } else {
      await this.ensurePackagedRuntime(stagingDir);
    }

    const hadExisting = await fs.exists(this.vibelogDir);
    if (hadExisting) await fs.move(this.vibelogDir, backupDir);
    try {
      await fs.move(stagingDir, this.vibelogDir);
      if (hadExisting) await fs.remove(backupDir);
    } catch (error) {
      await fs.remove(stagingDir);
      if (hadExisting && (await fs.exists(backupDir))) await fs.move(backupDir, this.vibelogDir);
      throw error;
    }
  }

  async prepare(options: { installDependencies?: boolean } = {}) {
    const installDependencies = options.installDependencies ?? true;
    if (await fs.exists(this.vibelogDir)) {
      const statePath = join(this.vibelogDir, '.vibelog-state.json');
      const state = (await fs.readJson(statePath).catch(() => null)) as {
        templateVersion?: number;
        templateFingerprint?: string;
        rendererFingerprint?: string;
      } | null;
      if (
        state?.templateVersion === TEMPLATE_VERSION &&
        state.templateFingerprint === templateFingerprint &&
        state.rendererFingerprint === rendererFingerprint
      ) {
        if (!installDependencies) await this.ensurePackagedRuntime(this.vibelogDir);
        logger.info('Using current ".vibelog" directory');
        return;
      }
      logger.info('Upgrading generated VibeLog template...');
    } else {
      logger.info('Initializing ".vibelog"...');
    }

    await this.initVibelogDir({ installDependencies });
  }

  async fetchContent({
    excludedSlugs = [],
  }: { excludedSlugs?: Iterable<string> } = {}): Promise<BuildContentSummary> {
    logger.info(`Fetching ${this.contentSource.name} content...`);

    const [{ posts: rawPosts }, author] = await Promise.all([
      this.contentSource.getPosts(),
      this.contentSource.getAuthor(),
    ]);
    const posts = normalizeSourcePosts(rawPosts, excludedSlugs);
    validateAuthor(author);
    logger.info(`Found ${String(posts.length)} posts by ${author.name}`);

    const config = await loadConfig(this.root);
    const siteTitle = config.site.title ?? basename(this.root);
    const siteDescription = config.site.description ?? author.bio;
    const siteLanguage = config.site.language ?? 'zh-Hant';

    const configContent = `// Auto-generated site configuration
export const SITE_TITLE = ${JSON.stringify(siteTitle)};
export const SITE_DESCRIPTION = ${JSON.stringify(siteDescription)};
export const SITE_LANGUAGE = ${JSON.stringify(siteLanguage)};
`;
    const configPath = join(this.vibelogDir, 'src', 'consts.ts');
    const configStagingPath = `${configPath}.${randomUUID()}.tmp`;
    const configBackupPath = `${configPath}.${randomUUID()}.backup`;
    await fs.writeFile(configStagingPath, configContent);

    const sourceDir = join(this.vibelogDir, 'src');
    const contentDir = join(sourceDir, 'content');
    const stagedContentDir = join(sourceDir, `.content-staging-${randomUUID()}`);
    const backupContentDir = join(sourceDir, `.content-backup-${randomUUID()}`);

    logger.info('Writing selected blog posts...');
    await writeSourceContent(stagedContentDir, posts, author);

    const hadContent = await fs.exists(contentDir);
    const hadConfig = await fs.exists(configPath);
    let contentBackedUp = false;
    let configBackedUp = false;
    let newContentInstalled = false;
    let newConfigInstalled = false;
    try {
      if (hadContent) {
        await fs.move(contentDir, backupContentDir);
        contentBackedUp = true;
      }
      if (hadConfig) {
        await fs.move(configPath, configBackupPath);
        configBackedUp = true;
      }
      await fs.move(stagedContentDir, contentDir);
      newContentInstalled = true;
      await fs.move(configStagingPath, configPath);
      newConfigInstalled = true;
    } catch (error) {
      if (newContentInstalled) await fs.remove(contentDir);
      if (newConfigInstalled) await fs.remove(configPath);
      await fs.remove(stagedContentDir);
      await fs.remove(configStagingPath);
      if (contentBackedUp && (await fs.exists(backupContentDir)))
        await fs.move(backupContentDir, contentDir);
      if (configBackedUp && (await fs.exists(configBackupPath)))
        await fs.move(configBackupPath, configPath);
      throw error;
    }
    if (contentBackedUp) await fs.remove(backupContentDir);
    if (configBackedUp) await fs.remove(configBackupPath);

    logger.info('Content updated successfully');
    return summarizeSource(
      { title: siteTitle, description: siteDescription, language: siteLanguage },
      author,
      posts,
    );
  }
}
export function createDevBuilder(options: DevBuilderOptions) {
  return new DevBuilder(options);
}

export interface BuildOptions {
  vibelogDir: string;
  outDir: string;
  site: string;
  onStageTiming?: (stage: BuildStage, durationMs: number) => void;
  searchIdentity?: string;
  searchCache?: { directory: string; identity: string };
  buildIdentity?: string;
}
export type BuildStage =
  | 'prepare'
  | 'source-copy'
  | 'astro'
  | 'syntax-css'
  | 'pagefind'
  | 'promote';
async function timed<T>(
  stage: BuildStage,
  report: BuildOptions['onStageTiming'],
  work: () => Promise<T>,
): Promise<T> {
  const started = performance.now();
  try {
    return await work();
  } finally {
    report?.(stage, Math.round(performance.now() - started));
  }
}
async function prepareDesignAssets(vibelogDir: string): Promise<void> {
  const design = validateBlogDesignSpecV2(
    await fs.readJson(join(vibelogDir, 'src', 'generated', 'design.json')),
  );
  const blogDirectory = join(vibelogDir, 'src', 'content', 'blog');
  const posts: ResolvablePost[] = [];
  for (const name of await fs.readdir(blogDirectory)) {
    if (!name.endsWith('.md')) continue;
    const sourcePost = parseFrontMatter(await fs.readFile(join(blogDirectory, name), 'utf8'));
    posts.push({
      slug: name.slice(0, -3),
      publishedAt: new Date(String(sourcePost.data.date)).toISOString(),
      ...(sourcePost.data.updatedDate
        ? { updatedAt: new Date(String(sourcePost.data.updatedDate)).toISOString() }
        : {}),
    });
  }
  const composition = resolveHomeComposition(design.pages.home, posts);
  await fs.writeJson(
    join(vibelogDir, 'src', 'generated', 'resolved-home.json'),
    Object.fromEntries(
      Object.values(composition.regions)
        .flat()
        .filter((section) => section.posts)
        .map((section) => [section.id, section.posts?.map((post) => post.slug) ?? []]),
    ),
  );
  await fs.writeFile(join(vibelogDir, 'public', 'design.css'), compileDesignCss(design));
}
// Tests import source modules; subprocesses always run the compiled runtime.
const renderWorkerUrl = new URL('../../dist/core/render-worker.js', import.meta.url);
async function renderInChild(
  options: RenderOptions,
  report: BuildOptions['onStageTiming'],
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = fork(renderWorkerUrl, [], {
      cwd: options.vibelogDir,
      execArgv: [],
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    let failure: Error | undefined;
    let completed = false;
    child.on('message', (message: RenderMessage) => {
      if (message.type === 'timing') {
        try {
          report?.(message.stage, message.durationMs);
        } catch (error) {
          failure = error instanceof Error ? error : new Error(String(error));
          child.kill();
        }
      } else if (message.type === 'error') failure = new Error(message.message);
      else if (message.type === 'complete') completed = true;
    });
    child.on('error', (error) => {
      failure = error;
    });
    // Wait for process exit before the caller removes its temporary directory.
    child.on('close', (code, signal) => {
      if (failure) reject(failure);
      else if (code === 0 && completed) resolve();
      else reject(new Error(`Blog renderer exited before completion (${signal ?? String(code)})`));
    });
    child.send(options, (error) => {
      if (error) {
        failure = error;
        child.kill();
      }
    });
  });
}

export async function buildFromVibelog({
  vibelogDir,
  outDir,
  site,
  onStageTiming,
  searchIdentity,
  searchCache,
  buildIdentity,
}: BuildOptions) {
  logger.info('Starting production build...');
  if (searchCache && searchIdentity !== searchCache.identity)
    throw new Error('Search cache identity does not match build identity');

  if (!(await fs.exists(vibelogDir))) {
    throw new Error('The generated Astro draft is missing. Sync the HackMD content first.');
  }

  const siteUrl = new URL(site);
  if (!['http:', 'https:'].includes(siteUrl.protocol)) {
    throw new Error('Site URL must use http or https');
  }

  const resolvedVibelogDir = resolve(vibelogDir);
  const projectRoot = dirname(resolvedVibelogDir);
  const finalOutDir = resolve(outDir);
  if (
    finalOutDir === parsePath(finalOutDir).root ||
    finalOutDir === projectRoot ||
    finalOutDir === resolvedVibelogDir ||
    isPathInside(resolvedVibelogDir, finalOutDir) ||
    !isPathInside(projectRoot, finalOutDir)
  ) {
    throw new Error('Build output must be a safe directory inside the project root');
  }

  await prepareDesignAssets(resolvedVibelogDir);

  logger.info('Building with Astro...');

  // Keep prerender chunks below the generated runtime so Node can resolve
  // externalized template dependencies through .vibelog/node_modules.
  const tempOutDir = join(resolvedVibelogDir, `.build-staging-${randomUUID()}`);
  const backupOutDir = `${finalOutDir}.vibelog-backup-${randomUUID()}`;
  try {
    await renderInChild(
      {
        vibelogDir: resolvedVibelogDir,
        outDir: tempOutDir,
        site: siteUrl.href,
        ...(searchCache
          ? { searchCache: { ...searchCache, directory: resolve(searchCache.directory) } }
          : {}),
      },
      onStageTiming,
    );
    if (searchIdentity)
      await fs.writeJson(join(tempOutDir, 'search-index.json'), { identity: searchIdentity });
    if (buildIdentity)
      await fs.writeJson(join(tempOutDir, 'build-identity.json'), { identity: buildIdentity });
  } catch (error) {
    await fs.remove(tempOutDir);
    throw error;
  }

  await timed('promote', onStageTiming, async () => {
    const hadOutput = await fs.exists(finalOutDir);
    if (hadOutput) await fs.move(finalOutDir, backupOutDir);
    try {
      await fs.move(tempOutDir, finalOutDir);
      if (hadOutput) await fs.remove(backupOutDir);
    } catch (error) {
      await fs.remove(tempOutDir);
      await fs.remove(finalOutDir);
      if (hadOutput && (await fs.exists(backupOutDir))) {
        await fs.move(backupOutDir, finalOutDir);
      }
      throw error;
    }
  });

  logger.info(`Production build completed in ${outDir}`);
}

export async function writeSourceSnapshot(
  vibelogDir: string,
  outDir: string,
  summary: BuildContentSummary,
): Promise<SourceSnapshotV1> {
  const root = resolve(vibelogDir);
  const destination = resolve(outDir);
  if (
    destination === parsePath(destination).root ||
    destination === root ||
    isPathInside(root, destination)
  )
    throw new Error('Source snapshot output must be outside the generated project');
  const snapshot = validateSourceSnapshot({
    version: 1,
    site: summary.site,
    author: summary.author,
    contentProfile: summary.contentProfile,
  });
  await fs.emptyDir(destination);
  await fs.copy(join(root, 'src', 'content'), join(destination, 'content'));
  await fs.writeJson(join(destination, 'source.json'), snapshot, { spaces: 2 });
  return snapshot;
}

export interface CompileBlogOptions {
  sourceDir: string;
  design: BlogDesignSpecV2;
  workDir: string;
  outDir: string;
  site: string;
  onStageTiming?: BuildOptions['onStageTiming'];
  searchIdentity?: string;
  searchCache?: BuildOptions['searchCache'];
  buildIdentity?: string;
}

export async function buildBlog({
  sourceDir,
  design: inputDesign,
  workDir,
  outDir,
  site,
  onStageTiming,
  searchIdentity,
  searchCache,
  buildIdentity,
}: CompileBlogOptions): Promise<void> {
  const sourceRoot = resolve(sourceDir);
  const root = resolve(workDir);
  const finalOutDir = resolve(outDir);
  if (!isPathInside(root, finalOutDir))
    throw new Error('Compiled output must be inside the build work directory');
  const source = validateSourceSnapshot(await fs.readJson(join(sourceRoot, 'source.json')));
  const design = validateBlogDesignSpecV2(inputDesign);
  const builder = new DevBuilder({
    root,
    contentSource: {
      name: ContentSourceName.HACKMD,
      getPosts: () => Promise.reject(new Error('Frozen source build cannot fetch posts')),
      getAuthor: () => Promise.reject(new Error('Frozen source build cannot fetch author')),
    },
  });
  await timed('prepare', onStageTiming, () => builder.prepare({ installDependencies: false }));
  await timed('source-copy', onStageTiming, () =>
    fs.copy(join(sourceRoot, 'content'), join(builder.vibelogDir, 'src', 'content'), {
      overwrite: true,
    }),
  );
  await fs.ensureDir(join(builder.vibelogDir, 'src', 'generated'));
  await fs.writeJson(join(builder.vibelogDir, 'src', 'generated', 'design.json'), design, {
    spaces: 2,
  });
  await fs.writeFile(
    join(builder.vibelogDir, 'src', 'consts.ts'),
    `// Auto-generated site configuration\nexport const SITE_TITLE = ${JSON.stringify(source.site.title)};\nexport const SITE_DESCRIPTION = ${JSON.stringify(source.site.description)};\nexport const SITE_LANGUAGE = ${JSON.stringify(source.site.language)};\n`,
  );
  await buildFromVibelog({
    vibelogDir: builder.vibelogDir,
    outDir: finalOutDir,
    site,
    onStageTiming,
    searchIdentity,
    searchCache,
    buildIdentity,
  });
}
