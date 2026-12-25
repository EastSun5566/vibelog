import { readPayload, type ApiPayload } from './api.js';
import type { ClientRoot, EditorDom } from './dom.js';

const sleep = (milliseconds: number) =>
  new Promise<void>((resolve) => window.setTimeout(resolve, milliseconds));

function unlockForm(statusNode: HTMLElement | null): void {
  const form = statusNode?.closest<HTMLFormElement>('form');
  form?.removeAttribute('aria-busy');
  for (const button of form?.querySelectorAll<HTMLButtonElement>('button[type="submit"]') ?? [])
    button.disabled = false;
}

/** Waits for an operation to end. */
export async function follow(
  url: string,
  onUpdate?: (payload: ApiPayload) => void,
): Promise<'succeeded' | 'failed'> {
  while (true) {
    const response = await fetch(url, {
      headers: { accept: 'application/json' },
      credentials: 'same-origin',
    });
    const payload = await readPayload(response);
    if (!response.ok) throw new Error(payload.error?.message ?? 'Could not read progress');
    onUpdate?.(payload);
    if (payload.status === 'succeeded' || payload.status === 'failed') return payload.status;
    await sleep(1000);
  }
}

async function poll(
  dom: EditorDom,
  url: string,
  statusNode: HTMLElement | null,
  successUrl = '/dashboard',
  trigger?: HTMLElement | null,
): Promise<'succeeded' | 'failed'> {
  const status = await follow(url, (payload) => {
    dom.updateProgress(statusNode, payload.progress);
    dom.showStatus(statusNode, payload.message ?? 'Working…', payload.status);
  });
  if (status === 'succeeded') {
    await sleep(350);
    if (document.querySelector('[data-editor-root]')) await dom.refreshEditor(successUrl, trigger);
    else window.location.assign(successUrl);
  }
  return status;
}

export function initializeOperations(root: ClientRoot, dom: EditorDom): void {
  for (const form of root.querySelectorAll<HTMLFormElement>('form[data-operation]')) {
    if (form.dataset.operationBound) continue;
    form.dataset.operationBound = 'true';
    form.addEventListener('submit', (event) => {
      const submitter = event.submitter;
      if (
        form.hasAttribute('data-mixed-actions') &&
        (!(submitter instanceof HTMLElement) || !submitter.hasAttribute('data-operation-submit'))
      )
        return;
      event.preventDefault();
      const buttons = [...form.querySelectorAll<HTMLButtonElement>('button[type="submit"]')];
      const button = submitter instanceof HTMLButtonElement ? submitter : buttons[0];
      const statusNode = dom.feedbackStatus(form, button);
      const buttonLabel = button?.textContent;
      // Read the form before disabling buttons: a disabled submitter drops its name/value.
      const body = new FormData(form, button);
      form.setAttribute('aria-busy', 'true');
      for (const item of buttons) item.disabled = true;
      if (button) button.textContent = 'Working…';
      dom.updateProgress(statusNode);
      dom.showStatus(statusNode, 'Submitted and waiting…', 'queued');
      const action = button?.hasAttribute('formaction') ? button.formAction : form.action;
      void fetch(action, {
        method: 'POST',
        body,
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
        .then(async (response) => {
          const payload = await readPayload(response);
          if (!response.ok || !payload.pollUrl) {
            if (payload.error?.code === 'blog_address_taken') {
              const input = form.querySelector<HTMLElement>('[data-blog-handle]');
              const error = form.querySelector<HTMLElement>('[data-blog-address-error]');
              input?.setAttribute('aria-invalid', 'true');
              if (error) {
                error.textContent =
                  payload.error.message ??
                  'That blog address is already taken. Choose another one.';
                error.hidden = false;
              }
            }
            throw new Error(payload.error?.message ?? 'Could not start the operation');
          }
          await poll(
            dom,
            payload.pollUrl,
            statusNode,
            payload.successUrl ?? form.dataset.successUrl ?? '/dashboard',
            button,
          );
        })
        .catch((error: unknown) => {
          dom.showStatus(
            statusNode,
            error instanceof Error ? error.message : 'This step failed. Try again.',
            'failed',
          );
        })
        .finally(() => {
          form.removeAttribute('aria-busy');
          for (const item of buttons) item.disabled = false;
          if (button) button.textContent = buttonLabel ?? 'Submit';
        });
    });
  }
}

export function initializeEditorSubmits(root: ClientRoot, dom: EditorDom): void {
  for (const form of root.querySelectorAll<HTMLFormElement>('form[data-editor-submit]')) {
    if (form.dataset.editorSubmitBound) continue;
    form.dataset.editorSubmitBound = 'true';
    form.addEventListener('submit', (event) => {
      const submitter = event.submitter;
      if (submitter instanceof HTMLElement && submitter.hasAttribute('data-operation-submit'))
        return;
      event.preventDefault();
      const button =
        submitter instanceof HTMLButtonElement
          ? submitter
          : form.querySelector<HTMLButtonElement>('button[type="submit"]');
      const label = button?.textContent;
      // Read the form before disabling the button: a disabled submitter drops its name/value.
      const body = new FormData(form, button);
      form.setAttribute('aria-busy', 'true');
      if (button) {
        button.disabled = true;
        button.textContent = 'Saving…';
      }
      void fetch(form.action, {
        method: 'POST',
        body,
        headers: { accept: 'text/html' },
        credentials: 'same-origin',
      })
        .then(async (response) => {
          if (!response.ok) {
            const payload = await readPayload(response);
            throw new Error(payload.error?.message ?? 'Could not save the change');
          }
          await dom.refreshEditor(response.url, button, response);
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : 'Could not save the change';
          const statusNode = dom.feedbackStatus(form, button);
          dom.announce(message);
          if (statusNode) {
            dom.showStatus(statusNode, message, 'failed');
          } else if (!form.querySelector('.inline-error')) {
            const errorNode = document.createElement('p');
            errorNode.className = 'inline-error';
            errorNode.setAttribute('role', 'alert');
            errorNode.textContent = 'Could not save the change. Try again.';
            form.append(errorNode);
          }
        })
        .finally(() => {
          form.removeAttribute('aria-busy');
          if (button) {
            button.disabled = false;
            button.textContent = label ?? 'Save';
          }
        });
    });
  }
}

export function initializePendingOperations(root: ClientRoot, dom: EditorDom): void {
  for (const statusNode of root.querySelectorAll<HTMLElement>('[data-poll-url]')) {
    if (statusNode.dataset.pollBound || !statusNode.dataset.pollUrl) continue;
    statusNode.dataset.pollBound = 'true';
    void poll(
      dom,
      statusNode.dataset.pollUrl,
      statusNode,
      statusNode.dataset.successUrl ?? '/dashboard',
    )
      .then((status) => {
        if (status === 'failed') unlockForm(statusNode);
      })
      .catch((error: unknown) => {
        dom.showStatus(
          statusNode,
          error instanceof Error ? error.message : 'Could not read progress',
          'failed',
        );
        unlockForm(statusNode);
      });
  }
}
