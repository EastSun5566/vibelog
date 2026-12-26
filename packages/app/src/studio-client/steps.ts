/** One change of one file since the last save, as Undo and Redo move over it. */
export interface Step {
  path: string;
  before: string;
  after: string;
  /** What made the change: changes with the same mark, e.g. of one drag, are one step. */
  mark: string | null;
}
/** The changes since the last save. They belong to the saved version they started from. */
export interface Steps {
  base: string;
  past: readonly Step[];
  future: readonly Step[];
}

const MAX_STEPS = 200;

export const noSteps = (base: string): Steps => ({ base, past: [], future: [] });

/** The steps over `base`: a design saved or restored since then starts with none. */
export const stepsOver = (steps: Steps, base: string): Steps =>
  steps.base === base ? steps : noSteps(base);

export function addStep(steps: Steps, step: Step): Steps {
  if (step.before === step.after) return steps;
  const last = steps.past.at(-1);
  const same =
    last !== undefined &&
    !steps.future.length &&
    step.mark !== null &&
    last.mark === step.mark &&
    last.path === step.path;
  const past = same
    ? [...steps.past.slice(0, -1), { ...last, after: step.after }]
    : [...steps.past, step].slice(-MAX_STEPS);
  return { ...steps, past, future: [] };
}

/** Ends the last step, so a change made while the design is being saved is not part of it. */
export function endStep(steps: Steps): Steps {
  const last = steps.past.at(-1);
  return last ? { ...steps, past: [...steps.past.slice(0, -1), { ...last, mark: null }] } : steps;
}

/** The steps over the design just saved: those made while it was being saved. */
export function stepsAfterSave(steps: Steps, atSave: Steps, base: string): Steps {
  return { base, past: steps.past.filter((step) => !atSave.past.includes(step)), future: [] };
}

/** Goes one step back; the step's file gets its `before` text. */
export function stepBack(steps: Steps): { steps: Steps; step: Step } | null {
  const step = steps.past.at(-1);
  if (!step) return null;
  return {
    step,
    steps: { ...steps, past: steps.past.slice(0, -1), future: [step, ...steps.future] },
  };
}

/** Goes one step forward; the step's file gets its `after` text. */
export function stepForward(steps: Steps): { steps: Steps; step: Step } | null {
  const [step, ...future] = steps.future;
  if (!step) return null;
  // Without its mark: a change right after Redo is a step of its own.
  return { step, steps: { ...steps, past: [...steps.past, { ...step, mark: null }], future } };
}
