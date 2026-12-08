import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Studio } from './Studio.js';

const root = document.getElementById('studio');
if (root?.dataset.blog)
  createRoot(root).render(
    <StrictMode>
      <Studio
        blogId={root.dataset.blog}
        ai={root.dataset.ai === 'true'}
        homeUrl={root.dataset.home}
      />
    </StrictMode>,
  );
