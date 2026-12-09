// The consumer steps of the local-mode fixture: the consumer's own method, on the models that have it.
import type {ConsumerStep} from '../../../equivalence/local/bridge.js';

const steps: Record<string, ConsumerStep> = {
  rename: (model, item) =>
    typeof model.rename === 'function' ? [() => model.rename({id: item.id})] : []
};
export default steps;
