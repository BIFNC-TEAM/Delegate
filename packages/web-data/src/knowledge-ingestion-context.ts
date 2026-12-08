import { AsyncLocalStorage } from "node:async_hooks";
import { Prisma } from "@prisma/client";

export async function lockKnowledgeAssetRows(tx: Prisma.TransactionClient, ownerId: string, assetIds: string[]) {
  if (assetIds.length) await tx.$queryRaw`
    SELECT id FROM "KnowledgeAsset" WHERE "ownerId" = ${ownerId}
      AND id IN (${Prisma.join(assetIds)}) ORDER BY id FOR UPDATE`;
}

export type IngestionCheckpoint = Record<string, string>;
export const knowledgeIngestionContext = new AsyncLocalStorage<{
  checkpoint: IngestionCheckpoint;
  save: (key: string, value: string) => Promise<void>;
}>();
export class KnowledgeProcessingPending extends Error {}
export const KNOWLEDGE_INGESTION_FOREGROUND_ATTEMPTS = 360;
