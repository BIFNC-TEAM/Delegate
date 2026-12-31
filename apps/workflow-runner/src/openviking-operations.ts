import {
  runOpenVikingMemoryDeletionRecoveryTick,
  runRepresentativeOpenVikingSyncJobsTick,
  runPublicKnowledgeRevocationCleanupTick,
  type OpenVikingMemoryDeletionTickSummary,
  type PublicKnowledgeRevocationCleanupSummary,
  type OpenVikingSyncTickSummary,
} from "@delegate/web-data";

export type OpenVikingOperationsTickResult = {
  sync: OpenVikingSyncTickSummary | null;
  memoryDeletion: OpenVikingMemoryDeletionTickSummary | null;
  publicKnowledgeCleanup: PublicKnowledgeRevocationCleanupSummary | null;
  failedLaneCodes: string[];
};

type OpenVikingOperationsDependencies = {
  runSyncJobsTick: typeof runRepresentativeOpenVikingSyncJobsTick;
  runMemoryDeletionTick: typeof runOpenVikingMemoryDeletionRecoveryTick;
  runRevocationCleanupTick: typeof runPublicKnowledgeRevocationCleanupTick;
};

const defaultDependencies: OpenVikingOperationsDependencies = {
  runSyncJobsTick: runRepresentativeOpenVikingSyncJobsTick,
  runMemoryDeletionTick: runOpenVikingMemoryDeletionRecoveryTick,
  runRevocationCleanupTick: runPublicKnowledgeRevocationCleanupTick,
};

export async function runOpenVikingOperationsTick(
  config: {
    lane?: "sync" | "memoryDeletion";
    syncBatchSize: number;
    memoryDeletionBatchSize: number;
  },
  dependencies: OpenVikingOperationsDependencies = defaultDependencies,
): Promise<OpenVikingOperationsTickResult> {
  const [sync, memoryDeletion, publicKnowledgeCleanup] = await Promise.allSettled([
    config.lane === "memoryDeletion" ? null : dependencies.runSyncJobsTick({
      limit: config.syncBatchSize,
    }),
    config.lane === "sync" ? null : dependencies.runMemoryDeletionTick({
      limit: config.memoryDeletionBatchSize,
    }),
    config.lane === "sync" ? null : dependencies.runRevocationCleanupTick({
      limit: config.memoryDeletionBatchSize,
    }),
  ]);

  return {
    sync: sync.status === "fulfilled" ? sync.value : null,
    memoryDeletion:
      memoryDeletion.status === "fulfilled"
        ? memoryDeletion.value
        : null,
    publicKnowledgeCleanup:
      publicKnowledgeCleanup.status === "fulfilled"
        ? publicKnowledgeCleanup.value
        : null,
    failedLaneCodes: [
      ...(sync.status === "rejected"
        ? ["openviking_sync_tick_failed"]
        : []),
      ...(memoryDeletion.status === "rejected"
        ? ["openviking_memory_deletion_tick_failed"]
        : []),
      ...(publicKnowledgeCleanup.status === "rejected"
        ? ["public_knowledge_revocation_cleanup_failed"]
        : []),
    ],
  };
}
