import { beforeAll, describe, expect, it } from 'vitest';
import { loadBundledDesign } from '../src/design/defaults.js';
import {
  createMemoryDesignStore,
  DesignStoreError,
  saveDesignRevision,
  type DesignStore,
} from '../src/design/revisions.js';
import { workspaceHash, type DesignWorkspace } from '../src/design/workspace.js';
import { DiagnosticError } from '../src/shared/diagnostics.js';
import { ENGINE_VERSION } from '../src/version.js';

let design: DesignWorkspace;
beforeAll(async () => {
  design = await loadBundledDesign();
});

function store(): DesignStore {
  let tick = 0;
  let next = 0;
  return createMemoryDesignStore({
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
    id: () => `rev-${String(++next)}`,
  });
}

const base = { engineVersion: ENGINE_VERSION, source: 'system' as const, prompt: null };

describe('design revisions', () => {
  it('stores workspaces by content and shares identical ones', async () => {
    const designs = store();
    const hash = await designs.putWorkspace(design);
    expect(hash).toBe(workspaceHash(design));
    expect(await designs.putWorkspace({ files: { ...design.files } })).toBe(hash);
    expect(await designs.getWorkspace(hash)).toEqual(design);
    expect(await designs.getWorkspace('missing')).toBeNull();
  });

  it('keeps a chain of immutable revisions per blog, newest first', async () => {
    const designs = store();
    const first = await saveDesignRevision(designs, {
      ...base,
      blogId: 'blog-a',
      parentId: null,
      workspace: design,
    });
    const edited: DesignWorkspace = {
      files: { ...design.files, 'components/footer.liquid': '<footer>edited</footer>' },
    };
    const second = await saveDesignRevision(designs, {
      ...base,
      source: 'ai',
      prompt: 'quieter footer',
      blogId: 'blog-a',
      parentId: first.id,
      workspace: edited,
    });
    await saveDesignRevision(designs, {
      ...base,
      blogId: 'blog-b',
      parentId: null,
      workspace: design,
    });

    expect(second).toMatchObject({
      parentId: first.id,
      engineVersion: ENGINE_VERSION,
      prompt: 'quieter footer',
    });
    expect(second.workspaceHash).not.toBe(first.workspaceHash);
    expect((await designs.listRevisions('blog-a')).map((item) => item.id)).toEqual([
      second.id,
      first.id,
    ]);
    expect(await designs.listRevisions('blog-a', { limit: 1 })).toEqual([second]);
    // The earlier revision still points at the original files.
    expect(await designs.getWorkspace(first.workspaceHash)).toEqual(design);
    expect(Object.isFrozen(first)).toBe(true);
  });

  it('refuses revisions that would break the history', async () => {
    const designs = store();
    const other = await saveDesignRevision(designs, {
      ...base,
      blogId: 'blog-b',
      parentId: null,
      workspace: design,
    });
    const refused = async (promise: Promise<unknown>) => {
      try {
        await promise;
      } catch (cause) {
        return cause instanceof DesignStoreError ? cause.code : cause;
      }
      return 'accepted';
    };
    expect(
      await refused(
        designs.createRevision({
          ...base,
          blogId: 'blog-a',
          parentId: null,
          workspaceHash: 'nope',
        }),
      ),
    ).toBe('workspace-missing');
    expect(
      await refused(
        saveDesignRevision(designs, {
          ...base,
          blogId: 'blog-a',
          parentId: 'nope',
          workspace: design,
        }),
      ),
    ).toBe('parent-missing');
    expect(
      await refused(
        saveDesignRevision(designs, {
          ...base,
          blogId: 'blog-a',
          parentId: other.id,
          workspace: design,
        }),
      ),
    ).toBe('parent-other-blog');
  });

  it('does not store a workspace that breaks the workspace rules', async () => {
    const designs = store();
    await expect(
      saveDesignRevision(designs, {
        ...base,
        blogId: 'blog-a',
        parentId: null,
        workspace: { files: { ...design.files, 'evil.js': 'alert(1)' } },
      }),
    ).rejects.toBeInstanceOf(DiagnosticError);
    expect(await designs.listRevisions('blog-a')).toEqual([]);
  });
});
