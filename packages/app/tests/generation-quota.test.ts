import { describe, expect, it, vi } from 'vitest';
import { GenerationError, type Generation, type GenerationService } from '@vibelog/engine';
import { withDailyGenerationLimits } from '../src/v3/generation-quota.js';

const input = { previewSessionId: 'session', userId: 'writer', prompt: 'Make it calm' };
function service(start: GenerationService['start']): GenerationService {
  const unused = () => Promise.reject(new Error('unused'));
  return {
    start,
    get: unused,
    cancel: unused,
    accept: unused,
    execute: unused,
    finished: unused,
    recoverInterrupted: unused,
    prune: unused,
  };
}

describe('daily limits on hosted AI generations', () => {
  it('counts a start against both limits and passes the request on', async () => {
    const generation = { id: 'generation' } as Generation;
    const start = vi.fn<GenerationService['start']>().mockResolvedValue(generation);
    const database = {
      consumeAiGeneration: vi.fn().mockResolvedValue(true),
      refundAiGeneration: vi.fn().mockResolvedValue(undefined),
    };
    const limited = withDailyGenerationLimits(service(start), database, { user: 20, global: 200 });
    expect(await limited.start(input)).toBe(generation);
    expect(database.consumeAiGeneration).toHaveBeenCalledWith(
      'writer',
      { user: 20, global: 200 },
      expect.any(Date),
    );
    expect(database.refundAiGeneration).not.toHaveBeenCalled();
  });

  it('refuses a start once a limit is used up, without calling the model', async () => {
    const start = vi.fn<GenerationService['start']>();
    const limited = withDailyGenerationLimits(
      service(start),
      { consumeAiGeneration: () => Promise.resolve(false), refundAiGeneration: vi.fn() },
      { user: 1, global: 1 },
    );
    const refused = limited.start(input);
    await expect(refused).rejects.toBeInstanceOf(GenerationError);
    await expect(refused).rejects.toMatchObject({ code: 'quota-exceeded' });
    expect(start).not.toHaveBeenCalled();
  });

  it('gives the count back when the service refuses to start', async () => {
    const busy = new GenerationError('busy', 'Another generation is running');
    const refundAiGeneration = vi.fn().mockResolvedValue(undefined);
    const limited = withDailyGenerationLimits(
      service(() => Promise.reject(busy)),
      { consumeAiGeneration: () => Promise.resolve(true), refundAiGeneration },
      { user: 20, global: 200 },
    );
    await expect(limited.start(input)).rejects.toBe(busy);
    expect(refundAiGeneration).toHaveBeenCalledWith('writer', expect.any(Date));
  });
});
