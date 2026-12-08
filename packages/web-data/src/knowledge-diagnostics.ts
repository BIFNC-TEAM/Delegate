import type { Prisma } from "@prisma/client";

import { prisma } from "./prisma";

export async function getKnowledgeMemoryDiagnostics(
  ownerId: string,
  db: Prisma.TransactionClient = prisma,
) {
  const owner = await db.owner.findUniqueOrThrow({
    where: { id: ownerId },
    select: { knowledgeMemoryDiagnostics: true },
  });
  const configured = process.env.OPENVIKING_KNOWLEDGE_MEMORY_DIAGNOSTICS?.trim();
  const deploymentDefault = configured ? configured === "true" : process.env.NODE_ENV === "development";
  return {
    override: owner.knowledgeMemoryDiagnostics,
    deploymentDefault,
    enabled: owner.knowledgeMemoryDiagnostics ?? deploymentDefault,
  };
}

export async function setKnowledgeMemoryDiagnostics(ownerId: string, override: boolean | null) {
  await prisma.owner.update({ where: { id: ownerId }, data: { knowledgeMemoryDiagnostics: override } });
  return getKnowledgeMemoryDiagnostics(ownerId);
}
