import { MemoryUseSourceKind, type EpisodeCitationSource, type Prisma } from "@prisma/client";

import { readCitationOutputOriginInTransaction, readCitationRangesInTransaction, readHistoricalCitationAcquisition } from "./citation-persistence";
import { prisma } from "./prisma";

export const generalModelAnswerSourceStatement =
  "来源说明：本回答未引用已授权知识或记忆，内容由通用模型生成。";

export const unverifiedToolFallbackAnswerSourceStatement =
  "来源说明：外部工具本轮未执行，以下内容由通用模型根据已有知识概括；未核验相关项目或仓库的最新内容，也未引用已授权知识或记忆。";

export const privateChannelSourceVerificationUnavailableStatement =
  "来源说明：暂时无法核验本次回答是否引用了已授权知识或记忆。为避免发送未经核验的内容，本次回答已被隐藏，请稍后重新提问。";

type PrivateChannelCitationFact = {
  title: string;
  memoryUseItem: {
    sourceKind: MemoryUseSourceKind;
    citedAt: Date | null;
    useRun: { generationRunId: string };
  } | null;
};

/**
 * Build the transport-only text for a Matrix or Telegram generation reply.
 *
 * The persisted Message remains the source-of-truth response body. This
 * function recomputes its footer from the finalized GenerationRun and its
 * exact citation ranges or legacy MessageCitation ledger on each attempt.
 */
export async function renderPrivateChannelGenerationDeliveryText(input: {
  generationRunId: string;
  outputMessageId: string;
  text: string;
}) {
  try {
    const run = await prisma.generationRun.findFirst({
      where: {
        id: input.generationRunId,
        outputMessageId: input.outputMessageId,
      },
      select: {
        id: true,
        contextSnapshot: true,
        outputMessage: {
          select: {
            id: true,
            text: true,
            content: true,
            citations: {
              orderBy: [{ createdAt: "asc" }, { id: "asc" }],
              select: {
                title: true,
                memoryUseItem: {
                  select: {
                    sourceKind: true,
                    citedAt: true,
                    useRun: { select: { generationRunId: true } },
                  },
                },
              },
            },
          },
        },
      },
    });
    if (
      !run?.outputMessage
      || run.id !== input.generationRunId
      || run.outputMessage.id !== input.outputMessageId
      || run.outputMessage.text !== input.text
    ) {
      return privateChannelSourceVerificationUnavailableStatement;
    }

    const runtimeOutcome = readVerifiedRuntimeOutcome(run.contextSnapshot);
    if (!runtimeOutcome) {
      return privateChannelSourceVerificationUnavailableStatement;
    }

    if (isRecord(run.outputMessage.content) && run.outputMessage.content.citationProtocol === "reference-v1") {
      const numbered = await prisma.$transaction(tx => renderNumberedPrivateChannelCitationsInTransaction(tx, input));
      if (numbered === null) return privateChannelSourceVerificationUnavailableStatement;
      if (numbered !== input.text) return numbered;
    }

    return renderPrivateChannelAnswerSourceFooter({
      text: run.outputMessage.text,
      modelGenerated: runtimeOutcome === "model",
      citations: run.outputMessage.citations.filter(
        (citation) =>
          citation.memoryUseItem?.citedAt
          && citation.memoryUseItem.useRun.generationRunId === run.id,
      ),
      unverifiedToolFallback:
        isRecord(run.outputMessage.content)
        && run.outputMessage.content.intent
          === "turn_plan_v3_stable_general_fallback",
    });
  } catch {
    return privateChannelSourceVerificationUnavailableStatement;
  }
}

export async function renderNumberedPrivateChannelCitationsInTransaction(tx: Prisma.TransactionClient, input: {
  generationRunId: string;
  outputMessageId: string;
  text: string;
}) {
  const origin = await readCitationOutputOriginInTransaction(tx, input.generationRunId, input.outputMessageId, "PROCESSING");
  if (!origin || origin.merged || !["matrix", "telegram"].includes(origin.scope.sourceChannel)) return null;
  const ranges = await readCitationRangesInTransaction(tx, input.outputMessageId, input.text);
  if (!ranges) return null;
  const sources = new Map<number, EpisodeCitationSource>();
  for (const range of ranges) {
    for (const item of range.sources) {
      if (!readHistoricalCitationAcquisition(origin, item.source, item.acquisition)) return null;
      sources.set(item.source.ordinal, item.source);
    }
  }
  if (!sources.size) return input.text;
  const footer = [...sources.values()].sort((a, b) => a.ordinal - b.ordinal)
    .map(source => `[来源 ${source.ordinal}] ${privateCitationLabel(source)}`).join("\n");
  return `${input.text}\n\n——\n${footer}`;
}

function privateCitationLabel(source: EpisodeCitationSource) {
  const title = isRecord(source.metadata) && typeof source.metadata.title === "string"
    ? safePrivateChannelSourceTitle(source.metadata.title) : undefined;
  switch (source.sourceKind) {
    case "public_knowledge": return `公开知识：${title ?? "已发布知识"}`;
    case "web": return title ?? "公开网页";
    case "mcp": return title ?? "外部工具结果";
    case "governed_memory":
      return isRecord(source.coordinate) && source.coordinate.sourceKind === MemoryUseSourceKind.CONTACT_MEMORY
        ? "本人历史信息" : "代表经验";
    default: return "已核验资料";
  }
}

export function renderPrivateChannelAnswerSourceFooter(input: {
  text: string;
  modelGenerated: boolean;
  unverifiedToolFallback?: boolean;
  citations: PrivateChannelCitationFact[];
}) {
  const sources = uniqueStable(
    input.citations.flatMap((citation) => {
      const memoryUseItem = citation.memoryUseItem;
      if (!memoryUseItem?.citedAt) return [];
      if (memoryUseItem.sourceKind === MemoryUseSourceKind.CONTACT_MEMORY) {
        return ["本人历史信息"];
      }
      if (
        memoryUseItem.sourceKind
        === MemoryUseSourceKind.REPRESENTATIVE_EXPERIENCE
      ) {
        return ["代表经验"];
      }
      if (memoryUseItem.sourceKind === MemoryUseSourceKind.PUBLIC_KNOWLEDGE) {
        return [`公开知识：${safePrivateChannelSourceTitle(citation.title) ?? "已发布知识"}`];
      }
      return [];
    }),
  );
  if (sources.length > 0) {
    return `${input.text}\n\n——\n来源：${sources.join("；")}`;
  }
  if (input.modelGenerated) {
    return `${input.text}\n\n——\n${input.unverifiedToolFallback
      ? unverifiedToolFallbackAnswerSourceStatement
      : generalModelAnswerSourceStatement}`;
  }
  return input.text;
}

function readVerifiedRuntimeOutcome(value: unknown): "model" | "fallback" | null {
  if (!isRecord(value)) return null;
  const outcome = value.runtimeOutcome;
  if (
    !isRecord(outcome)
    || outcome.version !== 1
    || (outcome.mode !== "model" && outcome.mode !== "fallback")
  ) {
    return null;
  }
  return outcome.mode;
}

function safePrivateChannelSourceTitle(value: string) {
  const normalized = value
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (
    !normalized
    || normalized.length > 120
    || /(?:[a-z][a-z0-9+.-]*:\/\/|viking:)/iu.test(normalized)
    || /(?:^|[\s._:/-])(?:uri|score|layer|session(?:[\s._-]*id)?)(?:$|[\s._:/-])/iu.test(
      normalized,
    )
  ) {
    return undefined;
  }
  return normalized;
}

function uniqueStable(values: string[]) {
  return [...new Set(values)];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
