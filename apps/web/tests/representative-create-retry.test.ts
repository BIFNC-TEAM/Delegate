import { describe, expect, it } from "vitest";
import { prepareRepresentativeCreation } from "../app/dashboard/dashboard-representative-directory";

describe("representative creation form", () => {
  it("reuses the pending operation only for a retry of the same normalized form", () => {
    const form = { ownerName: "Store", representativeName: "Support", slug: "", tagline: "" };
    const first = prepareRepresentativeCreation(form);
    expect(first.operationId).toMatch(/^[a-f0-9-]{36}$/);
    expect(prepareRepresentativeCreation({ ...form, representativeName: " Support ", slug: " " }, first)).toEqual(first);
    expect(prepareRepresentativeCreation({ ...form, ownerName: "New label" }, first).operationId).toBe(first.operationId);
    for (const key of ["representativeName", "slug", "tagline"]) {
      expect(prepareRepresentativeCreation({ ...form, [key]: "other" }, first).operationId).not.toBe(first.operationId);
    }
    expect(prepareRepresentativeCreation(form).operationId).not.toBe(first.operationId);
  });
});
