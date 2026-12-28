import type { UnifiedExpectedValueEngine } from './engine.ts';

// Internal adapter access only. Kept out of `engine.ts` so the `penro-loop/policy`
// wildcard export cannot reach another instance's estimators.
export const learning = new WeakMap<object, Pick<UnifiedExpectedValueEngine, 'snapshot' | 'restore'>>();
