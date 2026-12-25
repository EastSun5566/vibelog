import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Studio } from './Studio.js';
import type { BlogDna } from './style.js';

const root = document.getElementById('studio');

/** The blog's Blog DNA from the page, or undefined when it has none or it does not read. */
function readDna(text: string | undefined): BlogDna | undefined {
  if (!text) return undefined;
  try {
    const value = JSON.parse(text) as Partial<BlogDna>;
    return Array.isArray(value.notes) && typeof value.theme === 'string'
      ? (value as BlogDna)
      : undefined;
  } catch {
    return undefined;
  }
}

if (root?.dataset.blog)
  createRoot(root).render(
    <StrictMode>
      <Studio
        blogId={root.dataset.blog}
        ai={root.dataset.ai === 'true'}
        publish={root.dataset.publish === 'true'}
        homeUrl={root.dataset.home}
        dna={readDna(root.dataset.dna)}
      />
    </StrictMode>,
  );
