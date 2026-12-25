import { useEffect, useRef, useState } from 'react';
import { api, type Publication } from './api.js';

const POLL_MS = 1000;

type Step =
  | { name: 'reading' }
  | { name: 'confirm'; publication: Publication }
  | { name: 'working'; publication: Publication; message: string }
  | { name: 'done'; publication: Publication }
  | { name: 'failed'; message: string };

const articles = (count: number) => `${String(count)} ${count === 1 ? 'article' : 'articles'}`;

/** What going live means for this draft, in one sentence. */
export function publishText(publication: Publication): string {
  if (!publication.liveId)
    return `Your design and ${articles(publication.articles)} become public at ${publication.address}.`;
  return publication.articlesChanged
    ? `${publication.address} gets this design and the articles of your draft (${String(publication.articles)}).`
    : `${publication.address} gets this design. Your articles stay the same.`;
}

/**
 * The Studio's Publish button. It says what becomes public before it does anything, saves the
 * design when that is still needed, and follows the publication to the end.
 */
export function Publish({
  blogId,
  unsaved,
  disabled,
  onSave,
}: {
  blogId: string;
  /** The design has edits that are not saved: publishing saves them first. */
  unsaved: boolean;
  disabled: boolean;
  /** Saves the design; false when that did not work, which the bar then explains. */
  onSave: () => Promise<boolean>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [step, setStep] = useState<Step>({ name: 'reading' });
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const failed = (cause: unknown) => {
    setStep({
      name: 'failed',
      message: cause instanceof Error ? cause.message : 'Publishing did not work. Try again.',
    });
  };
  const open = async () => {
    dialog.current?.showModal();
    // A publication still running keeps its place.
    if (step.name === 'working') return;
    setStep({ name: 'reading' });
    try {
      const { publication } = await api.publication(blogId);
      setStep({ name: 'confirm', publication });
    } catch (cause) {
      failed(cause);
    }
  };
  const publish = async (publication: Publication) => {
    setStep({ name: 'working', publication, message: unsaved ? 'Saving…' : 'Publishing…' });
    try {
      if (unsaved && !(await onSave())) throw new Error('Your design could not be saved.');
      const { operationId } = await api.publish(blogId, publication.liveId);
      for (;;) {
        const { status, message } = await api.publishStatus(operationId);
        if (!mounted.current) return;
        if (status === 'succeeded') {
          setStep({ name: 'done', publication });
          return;
        }
        if (status === 'failed') throw new Error(message);
        setStep({ name: 'working', publication, message });
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
    } catch (cause) {
      failed(cause);
    }
  };
  const close = () => dialog.current?.close();

  const publication = step.name === 'confirm' ? step.publication : null;
  const nothing = Boolean(publication?.upToDate && !unsaved);
  const title =
    step.name === 'done'
      ? 'Your blog is live'
      : step.name === 'working'
        ? 'Publishing your blog'
        : step.name === 'failed'
          ? 'Not published'
          : nothing
            ? 'Everything is live'
            : 'Publish your blog?';
  return (
    <>
      <button
        type="button"
        className="publish"
        disabled={disabled && step.name !== 'working'}
        onClick={() => void open()}
      >
        Publish
      </button>
      <dialog
        ref={dialog}
        className="studio-publish"
        aria-labelledby="publish-title"
        data-step={step.name}
      >
        <h2 id="publish-title">{title}</h2>
        <div aria-live="polite">
          {step.name === 'reading' ? <p>Reading your draft…</p> : null}
          {publication?.verifyUrl ? (
            <p>
              First <a href={publication.verifyUrl}>confirm your HackMD account</a>. Save your
              design before you go.
            </p>
          ) : publication ? (
            <p>
              {nothing
                ? `${publication.address} already shows this design and your articles.`
                : publishText(publication)}
              {unsaved ? ' Your changes are saved first.' : ''}
            </p>
          ) : null}
          {step.name === 'working' ? <p>{step.message}</p> : null}
          {step.name === 'done' ? (
            <p>
              Everyone can read it at <strong>{step.publication.address}</strong>.
            </p>
          ) : null}
          {step.name === 'failed' ? <p className="studio-problem">{step.message}</p> : null}
        </div>
        <div className="studio-publish-actions">
          {publication && !publication.verifyUrl && !nothing ? (
            <button type="button" className="publish" onClick={() => void publish(publication)}>
              Publish now
            </button>
          ) : null}
          {step.name === 'done' || nothing ? (
            <a
              className="button"
              href={step.name === 'done' ? step.publication.url : publication?.url}
              target="_blank"
              rel="noreferrer"
            >
              View live site <span aria-hidden="true">↗</span>
            </a>
          ) : null}
          {step.name === 'failed' ? (
            <button type="button" onClick={() => void open()}>
              Try again
            </button>
          ) : null}
          <button type="button" onClick={close}>
            {publication && !nothing ? 'Cancel' : 'Close'}
          </button>
        </div>
      </dialog>
    </>
  );
}
