import { describe, expect, it } from "vitest";
import {
  checkWorkspaceChain, resolveWorkspaceChain, workspaceSelection,
} from "../src/workspace/scope";

describe("server-owned workspace hierarchy", () => {
  const rep = { id: "support-1", ownerId: "tenant-1", displayName: "Support" };
  const chain = resolveWorkspaceChain(rep);

  it("uses stable identities, never display names, with no optional parent records", () => {
    const other = resolveWorkspaceChain({ ...rep, id: "support-2", ownerId: "tenant-2" });
    expect(chain).toEqual({ platform: "platform", owner: rep.ownerId, representative: rep.id });
    expect(other.owner).not.toEqual(chain.owner);
    expect(other.representative).not.toEqual(chain.representative);
    expect(checkWorkspaceChain({ ...chain, organization: null, group: null }, rep)).toEqual(chain);
    expect(checkWorkspaceChain(chain, rep)).toEqual(chain);
  });

  it.each([
    { owner: "tenant-2" }, { representative: "support-2" }, { platform: null },
    { owner: null }, { representative: "" }, { parent: "support-1" },
    { group: "support-1" }, { organization: "tenant-1" }, { group: {} },
  ])("rejects a broken or forged snapshot chain %j", change => {
    expect(() => checkWorkspaceChain({ ...chain, ...change }, rep)).toThrow();
  });

  it.each([{ group: null }, { organization: {} }, { ownerId: "tenant-1" },
    { parent: "support-1" }, { platform: false }, { modules: ["refund"] }])(
    "rejects the entire mixed write %j", extra => {
      expect(workspaceSelection.safeParse({ owner: true, representative: true, ...extra }).success).toBe(false);
    },
  );

  it.each([false,true])("keeps source selection independent (owner %s)", owner => {
    for (const representative of [false,true]) {
      expect(workspaceSelection.parse({ owner, representative })).toEqual({ owner, representative });
    }
  });
});
