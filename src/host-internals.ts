import type { Replacement, replaceRanges } from './archive.ts';
import type { CompactionCommitEvent } from './policy-types.ts';
import type { PenroLoop } from './spi.ts';

export type PendingPolicyCommit = {
  savedTokens: number;
  event: CompactionCommitEvent;
  observedOutput?: number | null;
};

export interface StageReplaceOptions {
  retainedNodeIds?: ReadonlySet<string>;
}

/** Host publication can finish after the synchronous archive edit. */
export interface HostInternals {
  prepareReplace(changes: Replacement[], callId?: string, options?: StageReplaceOptions): {
    result: Omit<ReturnType<typeof replaceRanges>, 'cleanupCatalog'> & { receipt: string };
    cleanup: () => void;
    policyCommit?: PendingPolicyCommit;
  };
  adoptPrepared(commit: string): void;
  confirmReplace(policyCommit?: PendingPolicyCommit): void;
  discardPending(callId: string, commit?: string): void;
  alignPublished(callId: string, commit: string | undefined, published: ReadonlySet<string>): void;
  pendingEditSources(callId: string, commit?: string): { ids: string[]; fingerprints: string[] }[] | undefined;
  isActiveReplacement(id: string): boolean;
}

export const hostInternals = new WeakMap<PenroLoop, HostInternals>();
