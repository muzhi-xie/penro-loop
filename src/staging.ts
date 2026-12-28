import type { PenroLoop, Replacement } from './spi.ts';
import type { CompactionCommitEvent } from './policy-types.ts';

/** Only DSH publishes the tool result on a later step. Keep its two-phase
 * coordination internal, separate from the synchronous host SPI. */
export type PendingAdoption = { commit: string; event?: CompactionCommitEvent };
export const stagedReplacements = new WeakMap<PenroLoop, {
  prepare(changes: Replacement[], callId: string): ReturnType<PenroLoop['replace']> & PendingAdoption;
  canAdopt(commit: string): boolean;
  adopt(pending: PendingAdoption): void;
}>();
