import { describe, expect, it } from "vitest";

import { shouldUseSecurePublicChatCookie } from "../app/reps/[slug]/public-chat";

describe("LAN public chat cookie security", () => {
  it("allows HTTP only with the explicit development LAN flag", () => {
    const request = new Request("http://10.9.5.68:3002/reps/lin-founder-rep");
    expect(shouldUseSecurePublicChatCookie(request, {
      NODE_ENV: "development",
      NEXT_PUBLIC_REPRESENTATIVE_URL: "http://10.9.5.68:3002",
      DELEGATE_ALLOW_INSECURE_PUBLIC_CHAT_COOKIE: "true",
    })).toBe(false);
    expect(shouldUseSecurePublicChatCookie(request, {
      NODE_ENV: "development",
      NEXT_PUBLIC_REPRESENTATIVE_URL: "http://10.9.5.68:3002",
    })).toBe(true);
  });

  it("keeps HTTPS cookies secure even when the development flag is present", () => {
    const request = new Request("https://delegate.example.test/reps/lin-founder-rep");
    expect(shouldUseSecurePublicChatCookie(request, {
      NODE_ENV: "development",
      NEXT_PUBLIC_REPRESENTATIVE_URL: "https://delegate.example.test",
      DELEGATE_ALLOW_INSECURE_PUBLIC_CHAT_COOKIE: "true",
    })).toBe(true);
  });
});
