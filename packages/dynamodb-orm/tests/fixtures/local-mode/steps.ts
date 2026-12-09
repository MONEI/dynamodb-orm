// The consumer steps of the local-mode fixture: the consumer's own method, on the models that have it.
// FIXTURE_INJECT=stepThrows makes the step throw; stepCounts gives this lib's side no operation;
// consumerResult makes this lib's operation return nothing.
import type {ConsumerStep} from '../../../equivalence/local/bridge.js';
import {Docs} from './lib-models.js';
import {inject} from './schemas.js';

const steps: Record<string, ConsumerStep> = {
  rename: (model, item) => {
    if (typeof model.rename !== 'function') return [];
    if (inject === 'stepThrows') throw new RangeError('injected');
    if (inject === 'stepCounts' && model === Docs) return [];
    // The same write, but this lib's side returns nothing.
    if (inject === 'consumerResult' && model === Docs)
      return [
        async () => {
          await model.rename({id: item.id});
        }
      ];
    return [() => model.rename({id: item.id})];
  }
};
export default steps;
