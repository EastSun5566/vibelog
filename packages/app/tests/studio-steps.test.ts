import { describe, expect, it } from 'vitest';
import {
  addStep,
  endStep,
  noSteps,
  stepBack,
  stepForward,
  stepsAfterSave,
  stepsOver,
  type Steps,
} from '../src/studio-client/steps.js';

const change = (steps: Steps, before: string, after: string, mark: string | null = after) =>
  addStep(steps, { path: 'styles/theme.css', before, after, mark });

describe('undo steps over unsaved edits', () => {
  it('goes back and forward one change at a time', () => {
    let steps = change(change(noSteps('v1'), 'classic', 'paper'), 'paper', 'night');
    const back = stepBack(steps);
    expect(back?.step.before).toBe('paper');
    steps = back?.steps ?? steps;
    expect(stepBack(steps)?.step.before).toBe('classic');
    const forward = stepForward(steps);
    expect(forward?.step.after).toBe('night');
    expect(forward?.steps.future).toHaveLength(0);
    // A new change ends what Redo could bring back.
    expect(change(steps, 'paper', 'forest').future).toHaveLength(0);
  });

  it('counts a drag as one step, but not a change after Redo', () => {
    const dragged = change(change(noSteps('v1'), 'a', 'b', 'drag'), 'b', 'c', 'drag');
    expect(dragged.past).toHaveLength(1);
    const back = stepBack(dragged);
    expect(back?.step.before).toBe('a');
    const again = stepForward(back?.steps ?? dragged);
    expect(change(again?.steps ?? dragged, 'c', 'd', 'drag').past).toHaveLength(2);
    expect(
      addStep(dragged, { path: 'layout.liquid', before: '', after: 'x', mark: 'drag' }).past,
    ).toHaveLength(2);
  });

  it('keeps what is typed while the design is being saved', () => {
    const atSave = endStep(change(noSteps('v1'), 'a', 'ab', 'typing'));
    const typed = change(atSave, 'ab', 'abc', 'typing');
    const after = stepsAfterSave(typed, atSave, 'v2');
    expect(after).toMatchObject({ base: 'v2', past: [{ before: 'ab', after: 'abc' }], future: [] });
    expect(stepsAfterSave(atSave, atSave, 'v2')).toEqual(noSteps('v2'));
    expect(endStep(noSteps('v1'))).toEqual(noSteps('v1'));
  });

  it('ignores changes that change nothing, and belongs to one saved version', () => {
    expect(change(noSteps('v1'), 'a', 'a').past).toHaveLength(0);
    const steps = change(noSteps('v1'), 'a', 'b');
    expect(stepsOver(steps, 'v1')).toBe(steps);
    expect(stepsOver(steps, 'v2')).toEqual(noSteps('v2'));
    expect(stepBack(noSteps('v1'))).toBeNull();
    expect(stepForward(steps)).toBeNull();
  });
});
