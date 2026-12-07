import { GenerationError, type GenerationService } from '@vibelog/engine';
import type { AppDatabase } from '../database.js';

/**
 * Hosted AI generations count against the writer's and everyone's daily limits
 * (`VIBELOG_AI_USER_DAILY_LIMIT`, `VIBELOG_AI_GLOBAL_DAILY_LIMIT`). A start the service refuses
 * (another run is going, say) gives its count back.
 */
export function withDailyGenerationLimits(
  service: GenerationService,
  database: Pick<AppDatabase, 'consumeAiGeneration' | 'refundAiGeneration'>,
  limits: { user: number; global: number },
): GenerationService {
  return {
    ...service,
    async start(input) {
      const at = new Date();
      if (!(await database.consumeAiGeneration(input.userId, limits, at)))
        throw new GenerationError(
          'quota-exceeded',
          'Today’s AI design limit is used up. Try again tomorrow, or edit the files yourself.',
        );
      try {
        return await service.start(input);
      } catch (error) {
        await database.refundAiGeneration(input.userId, at);
        throw error;
      }
    },
  };
}
