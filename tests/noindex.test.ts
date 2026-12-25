import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import headersFile from "../public/_headers?raw";
import robotsTxt from "../public/robots.txt?raw";
import indexHtml from "../index.html?raw";
import worker from "../worker/index";
import { ROBOTS_TAG, withNoIndex } from "../worker/noindex";
import type { SessionData, StoredUser } from "../worker/types";

// #365: the admin portal stays out of search results. Static responses get
// X-Robots-Tag from public/_headers; every /api/* response gets it from the
// worker's default export.

const BASE = "https://portal.example.test";

async function seedSession(): Promise<string> {
  const email = `noindex-${crypto.randomUUID()}@acme.com`;
  const user: StoredUser = {
    id: crypto.randomUUID(),
    email,
    name: "Noindex Tester",
    org: "acme",
    passwordHash: "unused",
    salt: "unused",
    isAdmin: false,
    isSuperAdmin: false,
  };
  await env.AUTH_KV.put(`user:${email}`, JSON.stringify(user));
  const sessionId = crypto.randomUUID();
  const session: SessionData = {
    userId: user.id,
    email,
    name: user.name,
    org: user.org,
    isAdmin: false,
    isSuperAdmin: false,
    createdAt: new Date().toISOString(),
  };
  await env.AUTH_KV.put(`session:${sessionId}`, JSON.stringify(session));
  return sessionId;
}

function apiRequest(path: string, sessionId?: string): Request {
  const headers = new Headers({ "X-Requested-With": "XMLHttpRequest" });
  if (sessionId) headers.set("Cookie", `session=${sessionId}`);
  return new Request(`${BASE}${path}`, { headers });
}

describe("X-Robots-Tag on every /api/* response", () => {
  it("is the noindex, nofollow directive", () => {
    expect(ROBOTS_TAG).toBe("noindex, nofollow");
  });

  it.each([
    ["an unknown API route (404)", "/api/does-not-exist"],
    ["an unknown auth route (404)", "/api/auth/nope"],
  ])("is set on %s", async (_label, path) => {
    const res = await worker.fetch(apiRequest(path), env);
    expect(res.status).toBe(404);
    expect(res.headers.get("X-Robots-Tag")).toBe(ROBOTS_TAG);
  });

  it("is set on a same-origin refusal (403) and a missing session (401)", async () => {
    const forbidden = await worker.fetch(
      new Request(`${BASE}/api/share-config`),
      env
    );
    expect(forbidden.status).toBe(403);
    expect(forbidden.headers.get("X-Robots-Tag")).toBe(ROBOTS_TAG);

    const unauthorized = await worker.fetch(
      apiRequest("/api/share-config"),
      env
    );
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("X-Robots-Tag")).toBe(ROBOTS_TAG);
  });

  it("is set on a successful response, and the body and other headers are kept", async () => {
    const res = await worker.fetch(
      apiRequest("/api/share-config", await seedSession()),
      env
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Robots-Tag")).toBe(ROBOTS_TAG);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    expect(await res.json()).toHaveProperty("whatsapp_number");
  });
});

describe("withNoIndex", () => {
  it("works on a response whose headers are immutable, keeping status and headers", () => {
    const redirect = Response.redirect("https://example.test/elsewhere", 302);
    expect(() => redirect.headers.set("X-Test", "1")).toThrow();
    const out = withNoIndex(redirect);
    expect(out.status).toBe(302);
    expect(out.headers.get("Location")).toBe("https://example.test/elsewhere");
    expect(out.headers.get("X-Robots-Tag")).toBe(ROBOTS_TAG);
  });

  it("passes a streamed body through unchanged", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: one\n\n"));
        controller.enqueue(new TextEncoder().encode("data: two\n\n"));
        controller.close();
      },
    });
    const out = withNoIndex(
      new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      })
    );
    expect(out.headers.get("Content-Type")).toBe("text/event-stream");
    expect(await out.text()).toBe("data: one\n\ndata: two\n\n");
  });
});

describe("static files", () => {
  it("public/_headers sets X-Robots-Tag on every path", () => {
    const rules = headersFile
      .split("\n")
      .filter((line) => line.trim() !== "" && !line.trim().startsWith("#"));
    expect(rules).toEqual(["/*", "  X-Robots-Tag: noindex, nofollow"]);
  });

  it("robots.txt still allows crawling, so the noindex can be seen", () => {
    const rules = robotsTxt
      .split("\n")
      .filter((line) => line.trim() !== "" && !line.startsWith("#"));
    expect(rules).toEqual(["User-agent: *", "Allow: /"]);
  });

  it("index.html carries the robots meta tag", () => {
    expect(indexHtml).toContain(
      '<meta name="robots" content="noindex, nofollow" />'
    );
  });
});

describe("worker entry module", () => {
  it("exports only the default handler (the runtime rejects plain-value named exports)", async () => {
    // A named export such as a string constant made `vite preview` fail with
    // "Incorrect type for map entry ... not of type 'function or
    // ExportedHandler'": the runtime would not start the worker at all.
    const entry = await import("../worker/index");
    expect(Object.keys(entry)).toEqual(["default"]);
  });
});
