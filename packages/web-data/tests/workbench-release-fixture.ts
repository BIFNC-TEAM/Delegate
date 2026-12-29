import { randomUUID } from "node:crypto";
import type { z } from "zod";
import type { reviewRequest } from "../src/workspace/publication";
import {
  previewRepresentativeVersion, publishRepresentativeVersion,
  previewRepresentativeRestore, activateRepresentativeVersion,
} from "../src/conversation-platform";

type Release = Omit<z.input<typeof reviewRequest>, "mode"> & { publishedBy: string };

// Exercise the same two-step interface as the dashboard. Keep the confirmation
// separate so a test can change the live release after taking a preview.
export async function reviewWorkbenchRelease({ publishedBy, ...request }: Release) {
  const input = { ...request, mode: "full" as const };
  const { previewId } = await previewRepresentativeVersion(input);
  return { ...input, publishedBy, previewId, operationId: randomUUID() };
}

export async function publishWorkbenchRelease(request: Release) {
  return publishRepresentativeVersion(await reviewWorkbenchRelease(request));
}

export async function restoreWorkbenchRelease(input: {
  ownerId: string; representativeSlug: string; versionId: string; activatedBy: string;
}) {
  const { activatedBy, ...request } = input;
  const { previewId } = await previewRepresentativeRestore(request);
  return activateRepresentativeVersion({ ...request, previewId, activatedBy, operationId: randomUUID() });
}
