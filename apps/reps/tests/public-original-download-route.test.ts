import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  principal: vi.fn(), revalidate: vi.fn(), governed: vi.fn(), citation: vi.fn(),
  runtime: vi.fn(), representative: vi.fn(), asset: vi.fn(), storage: vi.fn(),
  expired: new Error("session expired"),
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: vi.fn() }) }));
vi.mock("../app/reps/[slug]/public-principal", () => ({
  resolvePublicAudienceRequestPrincipal: mocks.principal,
  publicAudiencePrincipalErrorStatus: (error: unknown) => error === mocks.expired ? 401 : null,
  setPublicAudienceSessionCookie: vi.fn(),
}));

// Run the workbench's publication and original-byte checks, isolating only I/O.
vi.mock("../../../packages/web-data/src/representative-setup", () => ({
  getPublicRepresentativeRuntime: mocks.runtime,
}));
vi.mock("../../../packages/web-data/src/prisma", () => ({
  prisma: {
    representative: { findUnique: mocks.representative },
    knowledgeAsset: { findFirst: mocks.asset },
  },
}));
vi.mock("../../../packages/web-data/src/knowledge-storage", async original => ({
  ...await original<typeof import("../../../packages/web-data/src/knowledge-storage")>(),
  readKnowledgeSource: mocks.storage,
}));
vi.mock("@delegate/web-data", async () => ({
  ...await import("../../../packages/web-data/src/workbench-download"),
  PublicMaterialAccessError: (await import("../../../packages/web-data/src/public-material-delivery")).PublicMaterialAccessError,
  resolveGovernedPublicMaterialDownload: mocks.governed,
  readCitationDownload: mocks.citation,
  getPublicRepresentativeRuntime: mocks.runtime,
}));

import { checksumKnowledgeSource } from "../../../packages/web-data/src/knowledge-storage";
import { GET as knowledge } from "../app/reps/[slug]/knowledge/[assetId]/download/route";
import { GET as materials } from "../app/reps/[slug]/materials/[assetId]/download/route";

const bytes = new TextEncoder().encode("original file A");
const file = { bytes, contentType: "text/plain", fileName: "a.txt" };
const source = {
  sourceObjectBucket: "bucket", sourceObjectKey: "object-key",
  sourceObjectChecksum: checksumKnowledgeSource(bytes), originalFileName: file.fileName,
};
const files = [{ id: "a", allowDownload: true }, { id: "b", allowDownload: false }];

function download(kind: "knowledge" | "materials", assetId = "a", query = "?versionId=v1") {
  const token = kind === "materials" ? "?token=signed" : query;
  const request = new Request(`https://delegate.test/reps/demo/${kind}/${assetId}/download${token}`);
  const route = kind === "knowledge" ? knowledge : materials;
  return route(request, { params: Promise.resolve({ slug: "demo", assetId }) });
}

async function expectDenied(response: Response, statuses: number[]) {
  expect(statuses).toContain(response.status);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.has("content-disposition")).toBe(false);
  expect(response.headers.has("location")).toBe(false);
  expect(await response.text()).not.toMatch(/original file|object-key/);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.principal.mockResolvedValue({
    principal: { mode: "authenticated", audienceId: "device", audienceIdentityId: "visitor" },
    revalidate: mocks.revalidate, sessionState: {},
  });
  mocks.runtime.mockResolvedValue({ status: "available", setup: { id: "rep", knowledgeSettings: { files } } });
  mocks.representative.mockResolvedValue({
    id: "rep", ownerId: "owner",
    activeVersion: {
      id: "v1",
      downloadGrants: [{ assetId: "a", ownerId: "owner", processingVersion: 2,
        checksum: "text-hash", sourceObjectChecksum: source.sourceObjectChecksum }],
      snapshot: {
        knowledgeSettings: { files },
        knowledgeAssets: files.map(({ id }) => ({
          assetId: id, checksum: "text-hash", processingVersion: 2, sourceObjectChecksum: source.sourceObjectChecksum,
        })),
      },
    },
  });
  mocks.asset.mockResolvedValue(source);
  mocks.storage.mockResolvedValue(file);
  mocks.citation.mockResolvedValue(file);
  mocks.governed.mockResolvedValue({ kind: "bytes", ...file, processingVersion: 2 });
});

describe.each(["knowledge", "materials"] as const)("C018 public original via /%s", kind => {
  it("rejects a copied link with only an anonymous identity before fetching the original", async () => {
    mocks.principal.mockImplementation(async ({ authenticatedRead }) => authenticatedRead ? null : ({
      principal: { mode: "anonymous", audienceId: "device", audienceIdentityId: "anonymous-identity" },
      revalidate: mocks.revalidate, sessionState: {},
    }));
    await expectDenied(await download(kind), [401]);
    expect(mocks.storage).not.toHaveBeenCalled();
    expect(mocks.governed).not.toHaveBeenCalled();
  });

  it("serves the authorized bytes and refuses the same link after logout", async () => {
    const response = await download(kind);
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    mocks.principal.mockRejectedValue(mocks.expired);
    await expectDenied(await download(kind), [401]);
  });

  it("withholds the original if authentication expires during the read", async () => {
    const revoke = () => mocks.revalidate.mockRejectedValue(mocks.expired);
    mocks.storage.mockImplementationOnce(async () => { revoke(); return file; });
    mocks.governed.mockImplementationOnce(async () => { revoke(); return { kind: "bytes", ...file, processingVersion: 2 }; });
    await expectDenied(await download(kind), [401]);
  });
});

describe("C018 published workbench file authorization", () => {
  it("does not grant access to an answer-only file with the same login", async () => {
    expect((await download("knowledge")).status).toBe(200);
    await expectDenied(await download("knowledge", "b"), [403, 404]);
    expect(mocks.storage).toHaveBeenCalledTimes(1);
  });

  it("rechecks the published download permission after reading storage", async () => {
    mocks.storage.mockImplementationOnce(async () => {
      mocks.runtime.mockResolvedValue({ status: "available", setup: { id: "rep", knowledgeSettings: { files: [] } } });
      return file;
    });
    await expectDenied(await download("knowledge"), [403, 404, 410]);
    expect(mocks.storage).toHaveBeenCalledOnce();
  });

  it("withholds replaced bytes even when the extracted text and asset ID match", async () => {
    mocks.storage.mockResolvedValue({ ...file, bytes: new TextEncoder().encode("original file B") });
    await expectDenied(await download("knowledge"), [403, 404, 410]);
  });

  it("fails closed if neither an original checksum nor an immutable object version is available", async () => {
    mocks.asset.mockResolvedValue({ ...source, sourceObjectChecksum: null });
    await expectDenied(await download("knowledge"), [403, 404, 410]);
  });
});

describe("versioned public and historical original downloads", () => {
  it.each(["", "?versionId=v1&versionId=v2", "?versionId=v1&messageId=m",
    "?versionId=v1&rangeId=r&ordinal=2", "?versionId=v1&rangeId=r&messageId=m&ordinal=-1",
    "?versionId=v1&rangeId=r&messageId=m&ordinal=1&ordinal=2",
  ])("rejects ambiguous or incomplete download parameters %s", async query => {
    await expectDenied(await download("knowledge", "a", query), [400, 403, 410]);
    expect(mocks.citation).not.toHaveBeenCalled();
    expect(mocks.storage).not.toHaveBeenCalled();
  });
  it("does not serve a newer published asset for an old public URL", async () => {
    await expectDenied(await download("knowledge", "a", "?versionId=old"), [403, 404, 410]);
    expect(mocks.storage).not.toHaveBeenCalled();
  });
  it("checks the selected historical citation against the server-authenticated visitor", async () => {
    const response = await download("knowledge", "a", "?versionId=v0&messageId=m&rangeId=r&ordinal=2");
    expect(mocks.citation).toHaveBeenCalledWith({
      representativeSlug: "demo", audienceId: "device", audienceIdentityId: "visitor",
      assetId: "a", versionId: "v0", messageId: "m", rangeId: "r", ordinal: 2,
    });
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    expect(mocks.revalidate).toHaveBeenCalled();
    expect(mocks.storage).not.toHaveBeenCalled();
  });
  it("withholds the historical original when the original visitor logs out during the read", async () => {
    mocks.citation.mockImplementationOnce(async () => {
      mocks.revalidate.mockRejectedValue(mocks.expired);
      return file;
    });
    await expectDenied(await download("knowledge", "a", "?versionId=v0&messageId=m&rangeId=r&ordinal=2"), [401]);
    expect(mocks.storage).not.toHaveBeenCalled();
  });
  it.each(["knowledge", "materials"] as const)("refuses anonymous identity even if the resolver returned a principal on %s", async kind => {
    mocks.principal.mockResolvedValue({ principal: { mode: "anonymous", audienceId: "device", audienceIdentityId: "anon" } });
    await expectDenied(await download(kind), [401]);
    expect(mocks.storage).not.toHaveBeenCalled();
    expect(mocks.governed).not.toHaveBeenCalled();
  });
});
