// worker#487 — BFF arms for the global language registry and the language
// code/variant fields: who may read the code list and registry, who may run
// the check report and a transfer, and that recoding a language is an EDIT.
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { __testInternals, handleConfig } from "../worker/config";
import type { SessionData } from "../worker/types";

afterEach(() => {
  vi.restoreAllMocks();
});

function makeSession(overrides: Partial<SessionData> = {}): SessionData {
  return {
    userId: crypto.randomUUID(),
    email: "alice@acme.com",
    name: "Alice",
    org: "acme",
    isAdmin: false,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeRequest(method: string, path: string, body?: unknown): Request {
  return new Request(`https://portal.example.test${path}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers:
      body === undefined ? undefined : { "Content-Type": "application/json" },
  });
}

function mockFetch(status = 200, body: unknown = {}) {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify(body), { status }))
    );
}

const call = (
  session: SessionData,
  method: string,
  path: string,
  body?: unknown
) =>
  handleConfig(
    makeRequest(method, path, body),
    env,
    session,
    path.split("?")[0]!
  );

const CODES = "/api/config/language-codes";
const REGISTRY = "/api/config/language-registry";
const TRANSFER = "/api/config/language-registry/arb/transfer";

describe("config — language codes and registry reads (#487)", () => {
  it("any session reads the code list from the worker's org-less route", async () => {
    const fetchSpy = mockFetch(200, { codes: [] });
    const res = await call(makeSession(), "GET", CODES);
    expect(res.status).toBe(200);
    expect(String(fetchSpy.mock.calls[0]![0])).toMatch(
      /\/api\/v1\/admin\/language-codes$/
    );
  });

  it("any session reads the registry (for 'Owned by …')", async () => {
    const fetchSpy = mockFetch(200, { entries: [] });
    const res = await call(makeSession(), "GET", REGISTRY);
    expect(res.status).toBe(200);
    expect(String(fetchSpy.mock.calls[0]![0])).toMatch(
      /\/api\/v1\/admin\/language-registry$/
    );
  });

  it("the check report is super-admin only", async () => {
    const fetchSpy = mockFetch(200, { entries: [], problems: [] });
    const denied = await call(
      makeSession({ isAdmin: true }),
      "GET",
      `${REGISTRY}?check=true`
    );
    expect(denied.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
    const allowed = await call(
      makeSession({ isSuperAdmin: true }),
      "GET",
      `${REGISTRY}?check=true`
    );
    expect(allowed.status).toBe(200);
    expect(String(fetchSpy.mock.calls[0]![0])).toContain(
      "language-registry?check=true"
    );
  });

  it("writes to the read routes are refused", async () => {
    const fetchSpy = mockFetch();
    expect(
      (await call(makeSession({ isSuperAdmin: true }), "PUT", REGISTRY, {}))
        .status
    ).toBe(405);
    expect(
      (await call(makeSession({ isSuperAdmin: true }), "POST", CODES, {}))
        .status
    ).toBe(405);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("config — language code transfer (#487)", () => {
  const body = { to_org: "jordan", to_language: "arabic" };

  it("an org admin gets 403 and nothing reaches the worker", async () => {
    const fetchSpy = mockFetch();
    const res = await call(
      makeSession({ isAdmin: true }),
      "POST",
      TRANSFER,
      body
    );
    expect(res.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a super admin's transfer is proxied with its body", async () => {
    const fetchSpy = mockFetch(200, { key: "arb" });
    const res = await call(
      makeSession({ isSuperAdmin: true }),
      "POST",
      TRANSFER,
      body
    );
    expect(res.status).toBe(200);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(String(url)).toMatch(
      /\/api\/v1\/admin\/language-registry\/arb\/transfer$/
    );
    expect(JSON.parse(String((init as RequestInit).body))).toEqual(body);
  });

  it("passes the worker's 409 through untouched", async () => {
    mockFetch(409, { code: "transfer_target_changed", error: "changed" });
    const res = await call(
      makeSession({ isSuperAdmin: true }),
      "POST",
      TRANSFER,
      body
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "transfer_target_changed" });
  });

  it("rejects a malformed key and a wrong method before the role check matters", async () => {
    const fetchSpy = mockFetch();
    const bad = await call(
      makeSession({ isSuperAdmin: true }),
      "POST",
      "/api/config/language-registry/ARABIC/transfer",
      body
    );
    expect(bad.status).toBe(400);
    expect((await call(makeSession(), "GET", TRANSFER)).status).toBe(405);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("config authz — #487 code/variant verbs", () => {
  const { computeRequiredVerbsForPut } = __testInternals;
  const current = { document: "# d\n", published: true, code: "arb" };

  it("recoding a published language demands edit and publish (it moves a global claim)", () => {
    for (const change of [
      { code: "apc" },
      { code: null },
      { variant: "dcv" },
    ]) {
      expect(
        computeRequiredVerbsForPut({ ...current, ...change }, current)
      ).toEqual(["edit", "publish"]);
    }
  });

  it("recoding a draft demands edit only (a draft holds no claim)", () => {
    const draft = { ...current, published: false };
    expect(
      computeRequiredVerbsForPut({ ...draft, code: "apc" }, draft)
    ).toEqual(["edit"]);
  });

  it("re-asserting, omitting, or null-against-absent changes nothing", () => {
    expect(computeRequiredVerbsForPut({ ...current }, current)).toEqual([]);
    expect(
      computeRequiredVerbsForPut(
        { document: "# d\n", published: true },
        current
      )
    ).toEqual([]);
    expect(
      computeRequiredVerbsForPut(
        { document: "# d\n", published: true, variant: null },
        current
      )
    ).toEqual([]);
  });
});
