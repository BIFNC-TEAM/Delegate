import { describe, expect, it } from "vitest";

import {
  DEV_TEST_OWNER_ACCOUNTS,
  DEV_TEST_VISITOR_ACCOUNTS,
  findDevTestAccount,
  isDevTestAccountsEnabled,
  isDevTestAccountsHostAllowed,
  isSameOriginDevTestRequest,
} from "../src/dev-test-accounts";

describe("dev-test account registry", () => {
  it("contains ten independent owners and ten independent visitors", () => {
    expect(DEV_TEST_OWNER_ACCOUNTS).toHaveLength(10);
    expect(DEV_TEST_VISITOR_ACCOUNTS).toHaveLength(10);
    expect(new Set(DEV_TEST_OWNER_ACCOUNTS.map((account) => account.alias)).size).toBe(10);
    expect(new Set(DEV_TEST_VISITOR_ACCOUNTS.map((account) => account.subject)).size).toBe(10);
  });

  it("only resolves allowlisted aliases", () => {
    expect(findDevTestAccount(DEV_TEST_OWNER_ACCOUNTS, " test-owner-03 ")?.subject)
      .toBe("delegate-dev-test-owner-03");
    expect(findDevTestAccount(DEV_TEST_OWNER_ACCOUNTS, "owner_dev_test_03")).toBeUndefined();
    expect(findDevTestAccount(DEV_TEST_VISITOR_ACCOUNTS, 3)).toBeUndefined();
  });

  it("requires development mode and the explicit feature flag", () => {
    expect(isDevTestAccountsEnabled({ NODE_ENV: "development", DELEGATE_TEST_ACCOUNTS_ENABLED: "true" })).toBe(true);
    expect(isDevTestAccountsEnabled({ NODE_ENV: "production", DELEGATE_TEST_ACCOUNTS_ENABLED: "true" })).toBe(false);
    expect(isDevTestAccountsEnabled({ NODE_ENV: "development", DELEGATE_TEST_ACCOUNTS_ENABLED: "false" })).toBe(false);
  });

  it("binds selector requests to the configured LAN origin", () => {
    const request = new Request("http://10.9.5.68:3001/__test/accounts");
    expect(isDevTestAccountsHostAllowed(request, "http://10.9.5.68:3001")).toBe(true);
    expect(isDevTestAccountsHostAllowed(new Request("http://localhost:3001/__test/accounts"), "http://10.9.5.68:3001")).toBe(false);
    expect(isSameOriginDevTestRequest(new Request("http://10.9.5.68:3001/__test/accounts", { headers: { Origin: "http://10.9.5.68:3001" } }), "http://10.9.5.68:3001")).toBe(true);
    expect(isSameOriginDevTestRequest(request, "http://10.9.5.68:3001")).toBe(false);
  });
});
