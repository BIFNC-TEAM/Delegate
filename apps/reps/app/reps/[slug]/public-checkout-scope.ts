import { createHash } from "node:crypto";

// Opaque comparison markers only. Authorization and wallet ownership are
// always resolved independently from the current verified cookies.
export function publicCheckoutScope(slug: string, audienceIdentityId: string) {
  return createHash("sha256")
    .update(JSON.stringify(["checkout", slug, audienceIdentityId]))
    .digest("hex");
}

export function publicDraftScope(slug: string, browserAudienceId: string) {
  return createHash("sha256")
    .update(JSON.stringify(["draft", slug, browserAudienceId]))
    .digest("hex");
}
