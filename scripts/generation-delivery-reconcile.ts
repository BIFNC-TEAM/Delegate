import { userInfo } from "node:os";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import {
  getGenerationDeliveryReconciliation,
  reconcileGenerationDelivery,
  type GenerationDeliveryReconciliationLookup,
} from "../packages/web-data/src/generation-delivery-reconciliation";
import { prisma } from "../packages/web-data/src/prisma";

const usage = "pnpm generation:reconcile <status|confirm> --conversation <id> (--run <id> | --message <id>) [--matrix-event <event-id>]";

export function parseGenerationDeliveryReconcileArgs(args: string[]) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      conversation: { type: "string", multiple: true },
      run: { type: "string", multiple: true },
      message: { type: "string", multiple: true },
      "matrix-event": { type: "string", multiple: true },
    },
  });
  const [action] = positionals;
  const conversationId = values.conversation?.[0]?.trim();
  const runId = values.run?.[0]?.trim();
  const outputMessageId = values.message?.[0]?.trim();
  const matrixEventId = values["matrix-event"]?.[0]?.trim();
  if (positionals.length !== 1 || (action !== "status" && action !== "confirm")
    || Object.values(values).some((value) => value.length !== 1 || !value[0]?.trim())
    || !conversationId || Boolean(runId) === Boolean(outputMessageId)
    || (action === "status" && matrixEventId)) throw new Error(usage);
  const lookup: GenerationDeliveryReconciliationLookup = runId
    ? { conversationId, runId }
    : { conversationId, outputMessageId: outputMessageId! };
  return { action, lookup, matrixEventId };
}

async function main(args: string[]) {
  let options: ReturnType<typeof parseGenerationDeliveryReconcileArgs>;
  try {
    options = parseGenerationDeliveryReconcileArgs(args);
  } catch {
    process.stderr.write(`${usage}\n`);
    return 2;
  }
  // This command uses the deployment database role. Run under a named operations OS account.
  if (!process.env.DATABASE_URL?.trim()) {
    process.stderr.write("Configure the authorized deployment DATABASE_URL before running reconciliation.\n");
    return 2;
  }
  const { action, lookup, matrixEventId } = options;
  try {
    if (action === "status") {
      const delivery = await getGenerationDeliveryReconciliation(lookup);
      process.stdout.write(`${JSON.stringify(delivery ?? { outcome: "not_found" })}\n`);
      return delivery ? 0 : 1;
    }
    const result = await reconcileGenerationDelivery({
      ...lookup,
      actor: userInfo().username,
      ...(matrixEventId ? { matrixEventId } : {}),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return result.outcome === "confirmed" || result.outcome === "already_confirmed" ? 0 : 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((exitCode) => { process.exitCode = exitCode; }).catch(() => {
    process.stderr.write("Generation delivery reconciliation failed.\n");
    process.exitCode = 3;
  });
}
