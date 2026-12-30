// Keep one pair for the lifetime of a visitor view. Neither marker grants
// access. The server checks both against the current cookies on each request.
export function createVisitorRequestFetch({ account, onChange, onHistoryVerified }: {
  onHistoryVerified?: () => void;
  account?: string | null | undefined;
  onChange?: (status: 401 | 403) => void;
} = {}) {
  let scope: { account: string; draft: string } | undefined;
  let expired = false;

  function invalidate(status: 401 | 403 = 403): never {
    const notify = !expired && scope;
    expired = true;
    if (notify) onChange?.(status);
    throw Object.assign(new Error("request_scope_changed"), { status });
  }

  return async (url: string, init: RequestInit) => {
    if (expired) return invalidate();
    const headers = new Headers(init.headers);
    if (scope) {
      headers.set("X-Delegate-Checkout-Scope", scope.account);
      headers.set("X-Delegate-Draft-Scope", scope.draft);
    } else if (init.method !== "GET" || !url.split("?")[0]?.endsWith("/request-workflow")) {
      throw new Error("request_workflow_unavailable");
    }

    const response = await fetch(url, { ...init, headers });
    init.signal?.throwIfAborted();
    if (expired) return invalidate();
    // History is loaded separately. A changed chat scope is a 409, whereas
    // workflow 409 responses are ordinary revision or replay conflicts.
    if (scope && response.status === 401) invalidate(401);
    if (scope && response.status === 403) {
      // A category can close while the visitor is editing a valid form.
      const denial = init.method === "POST" ? await response.clone().json().catch(() => null) : null;
      if (expired || denial?.error !== "request_not_permitted") invalidate();
    }
    if (scope && response.status === 409 && url.endsWith("/chat")) {
      const detail = init.method === "GET"
        ? await response.clone().json().catch(() => null)
        : null;
      if (init.method === "GET" && detail?.code === "chat_scope_changed") invalidate();
    }
    if (response.ok && init.method === "GET" && !url.endsWith("/chat")) {
      const current = response.headers.get("X-Delegate-Checkout-Scope");
      const draft = response.headers.get("X-Delegate-Draft-Scope");
      if (!current || !draft) throw new Error("request_workflow_unavailable");
      if ((account && current !== account) || (scope && (current !== scope.account || draft !== scope.draft))) return invalidate();
      scope = { account: current, draft };
    }
    if (scope && response.ok && init.method === "GET" && url.endsWith("/chat")) onHistoryVerified?.();
    return response;
  };
}
