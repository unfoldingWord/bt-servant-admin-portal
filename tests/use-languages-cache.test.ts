import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  applyLanguageDeletionToCache,
  applyOrgDefaultToCache,
  ReadTimeoutError,
  TRANSFER_MUTATION_KEY,
  fetchLanguageNow,
  isTransferOf,
  languageDeleteMutationOptions,
  languageQueryKeys,
  languageSaveMutationOptions,
  orgDefaultMutationOptions,
  pinCachedPublished,
  transferLanguageCodeMutationOptions,
} from "../src/hooks/use-languages";
import type {
  Language,
  OrgDefaultLanguage,
  OrgLanguages,
} from "../src/types/language";

afterEach(() => {
  vi.restoreAllMocks();
});

// #286 — the cache effects of the two mutations that can move the org
// default. Both were originally invalidating only the languages
// collection, which left two provable stale paths (below).

function makeClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

function seed(qc: QueryClient, org: string | null): void {
  qc.setQueryData<OrgLanguages>(languageQueryKeys.languages(org), {
    languages: [{ name: "hindi", document: "", published: true }],
  });
  qc.setQueryData<OrgDefaultLanguage>(languageQueryKeys.orgDefault(org), {
    supported: true,
    name: "hindi",
  });
}

function invalidatedKeys(spy: { mock: { calls: unknown[][] } }): unknown[][] {
  return spy.mock.calls.map(
    (call) => (call[0] as { queryKey: unknown[] }).queryKey
  );
}

describe("query keys", () => {
  it("the org-default key cannot collide with a language named 'default'", () => {
    // `default` is a legal language slug — the same collision worker#236
    // avoided by naming the route `languages-default`. A key of
    // ["languages", "default", org] would make the per-language cache
    // entry and the org-default entry the same cache slot.
    expect(languageQueryKeys.orgDefault(null)).not.toEqual(
      languageQueryKeys.language("default", null)
    );
    expect(languageQueryKeys.orgDefault(null)[0]).not.toBe(
      languageQueryKeys.languages(null)[0]
    );
  });

  it("keys are org-scoped so a cross-org view can't read the home org's default", () => {
    expect(languageQueryKeys.orgDefault("word-collective")).not.toEqual(
      languageQueryKeys.orgDefault(null)
    );
  });
});

describe("applyOrgDefaultToCache", () => {
  it("paints the new value immediately (no round-trip of dead UI)", () => {
    const qc = makeClient();
    seed(qc, null);
    applyOrgDefaultToCache(qc, null, { supported: true, name: "swahili" });
    expect(qc.getQueryData(languageQueryKeys.orgDefault(null))).toEqual({
      supported: true,
      name: "swahili",
    });
  });

  it("invalidates the org default AFTER painting, so an echo guess self-corrects", () => {
    // setOrgDefaultLanguage falls back to the requested slug when the 2xx
    // body isn't recognizable (worker#236 doesn't pin the envelope). That
    // optimistic value must be reconciled against the server rather than
    // trusted until the next page load.
    const qc = makeClient();
    seed(qc, null);
    const spy = vi.spyOn(qc, "invalidateQueries");
    applyOrgDefaultToCache(qc, null, { supported: true, name: "swahili" });
    expect(invalidatedKeys(spy)).toContainEqual(
      languageQueryKeys.orgDefault(null)
    );
  });

  it("also invalidates the collection the published-state notice reads", () => {
    const qc = makeClient();
    seed(qc, null);
    const spy = vi.spyOn(qc, "invalidateQueries");
    applyOrgDefaultToCache(qc, null, { supported: true, name: "swahili" });
    expect(invalidatedKeys(spy)).toContainEqual(
      languageQueryKeys.languages(null)
    );
  });

  it("scopes both invalidations to the org being viewed", () => {
    const qc = makeClient();
    const spy = vi.spyOn(qc, "invalidateQueries");
    applyOrgDefaultToCache(qc, "word-collective", {
      supported: true,
      name: "hindi",
    });
    for (const key of invalidatedKeys(spy)) {
      expect(key).toContain("word-collective");
    }
  });

  it("clearing writes null through rather than dropping the entry", () => {
    const qc = makeClient();
    seed(qc, null);
    applyOrgDefaultToCache(qc, null, { supported: true, name: null });
    expect(qc.getQueryData(languageQueryKeys.orgDefault(null))).toEqual({
      supported: true,
      name: null,
    });
  });
});

// The org-context switch race: a super admin hits Set on org A and picks
// org B from the context selector before the PUT resolves. TanStack hands
// a settled mutation the LATEST options closure, so a hook that read an
// ambient org key would apply A's outcome to B. These tests drive the
// exact options objects the hooks use and assert both the request target
// and the cache write follow the mutate-time variables instead.

describe("orgDefaultMutationOptions — org travels in the variables", () => {
  it("sends the PUT to the org named at mutate time", async () => {
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ name: "hindi" })));
    const opts = orgDefaultMutationOptions(makeClient());
    await opts.mutationFn({ name: "hindi", org: "alpha" });
    expect(String(spy.mock.calls[0]![0])).toBe(
      "/api/config/languages-default?org=alpha"
    );
  });

  it("writes the result to the mutate-time org, even after the view moved on", async () => {
    const qc = makeClient();
    seed(qc, "alpha");
    seed(qc, "beta");
    const opts = orgDefaultMutationOptions(qc);
    // The user is now looking at beta; this settled request was made
    // against alpha.
    opts.onSuccess(
      { supported: true, name: "swahili" },
      {
        name: "swahili",
        org: "alpha",
      }
    );
    expect(qc.getQueryData(languageQueryKeys.orgDefault("alpha"))).toEqual({
      supported: true,
      name: "swahili",
    });
    expect(qc.getQueryData(languageQueryKeys.orgDefault("beta"))).toEqual({
      supported: true,
      name: "hindi",
    });
  });

  it("same-org (null key) writes are unaffected by the pinning", async () => {
    const qc = makeClient();
    seed(qc, null);
    const opts = orgDefaultMutationOptions(qc);
    opts.onSuccess({ supported: true, name: null }, { name: null, org: null });
    expect(qc.getQueryData(languageQueryKeys.orgDefault(null))).toEqual({
      supported: true,
      name: null,
    });
  });
});

describe("languageSaveMutationOptions — org travels in the variables", () => {
  it("sends the PUT to the org named at mutate time", async () => {
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ language: { name: "hindi" } }))
      );
    const opts = languageSaveMutationOptions(makeClient());
    await opts.mutationFn({
      name: "hindi",
      body: { document: "x" },
      org: "alpha",
    });
    expect(String(spy.mock.calls[0]![0])).toBe(
      "/api/config/languages/hindi?org=alpha"
    );
  });

  it("invalidates the mutate-time org after the ambient key moved on", async () => {
    // Reachable, not theoretical: the org-context dialog offers "Discard
    // and switch" WHILE a save is in flight. With a closure-read key, org
    // A's completed save would refresh org B and leave A's cache holding
    // the pre-save document — a save that looks lost, and a stale base for
    // the next edit to overwrite it from.
    const qc = makeClient();
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const setSpy = vi.spyOn(qc, "setQueryData");
    const cancelSpy = vi.spyOn(qc, "cancelQueries");
    const saved: Language = { name: "hindi", document: "x", published: false };
    await languageSaveMutationOptions(qc).onSuccess(saved, {
      name: "hindi",
      body: { document: "x" },
      org: "alpha",
    });
    // The language registry (#487) is one table for every org, so its key
    // carries no org; every org-scoped key must be the mutate-time org.
    const keys = invalidatedKeys(invalidateSpy);
    expect(keys).toContainEqual([...languageQueryKeys.registry]);
    for (const key of keys) {
      if (key[0] === languageQueryKeys.registry[0]) continue;
      expect(key).toContain("alpha");
    }
    // The seed and the cancel are pinned to the mutate-time org too.
    expect(setSpy).toHaveBeenCalledWith(
      languageQueryKeys.language("hindi", "alpha"),
      saved
    );
    for (const call of cancelSpy.mock.calls) {
      expect((call[0] as { queryKey: unknown[] }).queryKey).toContain("alpha");
    }
  });

  it("seeds the detail cache, upserts the collection, and cancels both GETs", async () => {
    // Seeding (not invalidating) the detail query is what stops a later select
    // of an overwritten language from painting its pre-save document from an
    // inactive-but-stale cache (grok rd-3). The collection upsert makes a
    // just-created slug immediately `existing` (grok rd-5), and BOTH GETs are
    // cancelled first so an in-flight fetch can't settle over the writes (grok
    // rd-6).
    const qc = makeClient();
    qc.setQueryData<OrgLanguages>(languageQueryKeys.languages(null), {
      languages: [],
    });
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const cancelSpy = vi.spyOn(qc, "cancelQueries");
    const saved: Language = { name: "hindi", document: "x", published: false };
    await languageSaveMutationOptions(qc).onSuccess(saved, {
      name: "hindi",
      body: { document: "x" },
      org: null,
    });
    // Detail seeded, collection upserted with the new row.
    expect(qc.getQueryData(languageQueryKeys.language("hindi", null))).toEqual(
      saved
    );
    expect(
      qc.getQueryData<OrgLanguages>(languageQueryKeys.languages(null))
        ?.languages
    ).toContainEqual(saved);
    // Both GETs cancelled before the writes.
    const cancelledKeys = cancelSpy.mock.calls.map(
      (call) => (call[0] as { queryKey: unknown[] }).queryKey
    );
    expect(cancelledKeys).toContainEqual(
      languageQueryKeys.language("hindi", null)
    );
    expect(cancelledKeys).toContainEqual(languageQueryKeys.languages(null));
    // Collection still invalidated for eventual reconciliation.
    expect(invalidatedKeys(invalidateSpy)).toContainEqual(
      languageQueryKeys.languages(null)
    );
  });
});

describe("languageDeleteMutationOptions — org travels in the variables", () => {
  it("sends the DELETE to the org named at mutate time", async () => {
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    const opts = languageDeleteMutationOptions(makeClient());
    await opts.mutationFn({ name: "hindi", org: "alpha" });
    expect(String(spy.mock.calls[0]![0])).toBe(
      "/api/config/languages/hindi?org=alpha"
    );
  });

  it("invalidates the mutate-time org, not whichever org is on screen", () => {
    const qc = makeClient();
    const spy = vi.spyOn(qc, "invalidateQueries");
    languageDeleteMutationOptions(qc).onSuccess(undefined, {
      name: "hindi",
      org: "alpha",
    });
    for (const key of invalidatedKeys(spy)) {
      expect(key).toContain("alpha");
    }
  });
});

describe("applyLanguageDeletionToCache", () => {
  it("invalidates the cached org default, not just the collection", () => {
    // Stale path: admin B clears the default; admin A's cache still names
    // "hindi". A's delete of "hindi" then succeeds upstream (no 409,
    // because it is no longer the default) — and with only the collection
    // refreshed, A's page renders the drift warning about a language A
    // just deleted, as a pure cache artifact.
    const qc = makeClient();
    seed(qc, null);
    const spy = vi.spyOn(qc, "invalidateQueries");
    applyLanguageDeletionToCache(qc, null);
    expect(invalidatedKeys(spy)).toContainEqual(
      languageQueryKeys.orgDefault(null)
    );
    expect(invalidatedKeys(spy)).toContainEqual(
      languageQueryKeys.languages(null)
    );
  });

  it("scopes the invalidation to the org being viewed", () => {
    const qc = makeClient();
    const spy = vi.spyOn(qc, "invalidateQueries");
    applyLanguageDeletionToCache(qc, "word-collective");
    for (const key of invalidatedKeys(spy)) {
      expect(key).toContain("word-collective");
    }
  });
});

// Bench round 1 (Frank #2): after a transfer, the former owner's cached row
// still says published. Invalidate alone leaves an unwatched row in the
// cache, and the page's one-time sync would seed `published: true` from it.
describe("transferLanguageCodeMutationOptions — stale rows after a transfer", () => {
  const vars = {
    key: "arb",
    org: "acme",
    language: "msa",
    cacheOrg: null,
    sessionOrg: "acme",
  };

  it("evicts unwatched rows but keeps rows a page is showing", async () => {
    const qc = makeClient();
    const formerOwner = languageQueryKeys.language("arabic", "jordan");
    qc.setQueryData<Language>(formerOwner, {
      name: "arabic",
      document: "",
      published: true,
      code: "arb",
    });
    qc.setQueryData(languageQueryKeys.registry, []);
    const target = languageQueryKeys.language("msa", null);
    const unwatch = watch(qc, target, {
      name: "msa",
      document: "# d",
      published: false,
    });
    await transferLanguageCodeMutationOptions(qc).onSettled(
      undefined,
      null,
      vars
    );
    expect(qc.getQueryData(formerOwner)).toBeUndefined();
    // The row on screen survives (and now says published).
    expect(qc.getQueryData<Language>(target)?.published).toBe(true);
    // The registry is refreshed, not dropped.
    expect(qc.getQueryData(languageQueryKeys.registry)).toEqual([]);
    unwatch();
  });
});

// A page observing a row, as an open Languages page does. staleTime: Infinity
// so subscribing doesn't fetch; the row stays "active" (not evictable).
function watch(qc: QueryClient, queryKey: readonly unknown[], row: Language) {
  qc.setQueryData(queryKey, row);
  const observer = new QueryObserver(qc, {
    queryKey,
    queryFn: () => new Promise<Language>(() => {}),
    staleTime: Infinity,
  });
  return observer.subscribe(() => {});
}

// Route fetch by method: the transfer POST and the language GET.
function mockServer(post: () => Response, get: () => Response) {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation((_url, init) =>
      Promise.resolve((init?.method ?? "GET") === "POST" ? post() : get())
    );
}

// #487 bench round 4 (Frank): transfer handling must not live in the page
// that started it. Driven through the mutation cache, the same path the page
// uses, with a page that opened during the transfer and loaded the stale
// pre-transfer row.
describe("transfer mutation reconciles the cache before it stops pending (#487)", () => {
  const vars = {
    key: "arb",
    org: "acme",
    language: "msa",
    cacheOrg: null,
    sessionOrg: "acme",
  };
  const target = languageQueryKeys.language("msa", null);
  const stale: Language = { name: "msa", document: "# d", published: false };
  const pendingFor = (qc: QueryClient) =>
    qc.isMutating({
      mutationKey: TRANSFER_MUTATION_KEY,
      predicate: (m) => isTransferOf(m.state.variables, "msa", null),
    });
  const run = (qc: QueryClient) =>
    qc
      .getMutationCache()
      .build(qc, transferLanguageCodeMutationOptions(qc))
      .execute(vars)
      .catch(() => null);

  it("success: pending until the reopened page's row says published", async () => {
    const qc = makeClient();
    const unwatch = watch(qc, target, stale);
    let answer: (r: Response) => void = () => {};
    vi.spyOn(globalThis, "fetch").mockImplementation(
      () => new Promise<Response>((res) => (answer = res))
    );
    // What the row says at the moment the mutation stops being pending: the
    // moment a page re-enables its saves.
    let rowWhenSettled: boolean | undefined | "never" = "never";
    const unsub = qc.getMutationCache().subscribe((e) => {
      const status = e.mutation?.state.status;
      if (e.type === "updated" && (status === "success" || status === "error"))
        rowWhenSettled = qc.getQueryData<Language>(target)?.published;
    });
    const done = run(qc);
    await Promise.resolve();
    expect(pendingFor(qc)).toBe(1);
    answer(new Response(JSON.stringify({ key: "arb" }), { status: 200 }));
    await done;
    expect(pendingFor(qc)).toBe(0);
    expect(rowWhenSettled).toBe(true);
    expect(qc.getQueryData<Language>(target)?.published).toBe(true);
    unsub();
    unwatch();
  });

  it("failure: a successful re-read decides", async () => {
    for (const published of [true, false]) {
      const qc = makeClient();
      const unwatch = watch(
        qc,
        target,
        published ? stale : { ...stale, published: true }
      );
      mockServer(
        () =>
          new Response(JSON.stringify({ error: "stopped" }), { status: 503 }),
        () =>
          new Response(JSON.stringify({ ...stale, published }), { status: 200 })
      );
      await run(qc);
      expect(qc.getQueryData<Language>(target)?.published).toBe(published);
      unwatch();
      vi.restoreAllMocks();
    }
  });

  it("failure with an unreadable row: assume published", async () => {
    const qc = makeClient();
    const unwatch = watch(qc, target, stale);
    mockServer(
      () => new Response(JSON.stringify({ error: "stopped" }), { status: 503 }),
      () => new Response("down", { status: 503 })
    );
    await run(qc);
    expect(qc.getQueryData<Language>(target)?.published).toBe(true);
    unwatch();
  });

  // Bench round 5 (Frank): the former owner opened mid-transfer is an ACTIVE
  // row, so eviction keeps it. Its page adopts `published` from the cache
  // when the transfer settles, so the row must already be re-read by then.
  it("success: an open former owner's row is re-read before it stops pending", async () => {
    const qc = makeClient();
    const unwatchTarget = watch(qc, target, stale);
    const formerOwner = languageQueryKeys.language("arabic", "jordan");
    const owner: Language = {
      name: "arabic",
      document: "# local",
      published: true,
      code: "arb",
    };
    const unwatchOwner = watch(qc, formerOwner, owner);
    const fetchSpy = mockServer(
      () => new Response(JSON.stringify({ key: "arb" }), { status: 200 }),
      () => new Response(JSON.stringify({ ...owner, published: false }))
    );
    let ownerWhenSettled: boolean | undefined | "never" = "never";
    const unsub = qc.getMutationCache().subscribe((e) => {
      const status = e.mutation?.state.status;
      if (e.type === "updated" && (status === "success" || status === "error"))
        ownerWhenSettled = qc.getQueryData<Language>(formerOwner)?.published;
    });
    await run(qc);
    expect(ownerWhenSettled).toBe(false);
    // The target is pinned, not re-read, on success.
    expect(qc.getQueryData<Language>(target)?.published).toBe(true);
    const gets = fetchSpy.mock.calls.filter(
      ([, init]) => (init?.method ?? "GET") === "GET"
    );
    expect(gets.length).toBeGreaterThan(0);
    expect(gets.every(([url]) => /\/arabic\b/.test(String(url)))).toBe(true);
    unsub();
    unwatchOwner();
    unwatchTarget();
  });

  it("isTransferOf matches only the same language and cache org", () => {
    expect(isTransferOf(vars, "msa", null)).toBe(true);
    expect(isTransferOf(vars, "msa", "acme")).toBe(false);
    expect(isTransferOf(vars, "other", null)).toBe(false);
    expect(isTransferOf(undefined, "msa", null)).toBe(false);
    expect(isTransferOf(vars, null, null)).toBe(false);
  });
});

// #487 bench round 2 (Frank): after a successful transfer the target's cached
// row must say published before saves are unblocked. Otherwise leaving and
// reopening the language reloads the pre-transfer `published: false`, and the
// next save unpublishes it and frees the code.
describe("pinCachedPublished (#487)", () => {
  it("still writes the row when a cancel rejects", async () => {
    const qc = makeClient();
    const key = languageQueryKeys.language("msa", null);
    qc.setQueryData<Language>(key, {
      name: "msa",
      document: "",
      published: false,
    });
    vi.spyOn(qc, "cancelQueries").mockRejectedValue(new Error("boom"));
    await pinCachedPublished(qc, "msa", null, true);
    expect(qc.getQueryData<Language>(key)?.published).toBe(true);
    vi.restoreAllMocks();
  });

  const row: Language = { name: "msa", document: "# d", published: false };

  it("writes the decided flag into the detail row and the list row", async () => {
    const qc = makeClient();
    qc.setQueryData(languageQueryKeys.language("msa", "acme"), row);
    qc.setQueryData<OrgLanguages>(languageQueryKeys.languages("acme"), {
      languages: [row, { name: "other", document: "", published: false }],
    });
    await pinCachedPublished(qc, "msa", "acme", true);
    expect(
      qc.getQueryData(languageQueryKeys.language("msa", "acme"))
    ).toMatchObject({
      published: true,
      document: "# d",
    });
    const list = qc.getQueryData<OrgLanguages>(
      languageQueryKeys.languages("acme")
    );
    expect(list?.languages.map((l) => l.published)).toEqual([true, false]);
  });

  it("a read started before the transfer can't land afterwards and put false back", async () => {
    const qc = makeClient();
    qc.setQueryData(languageQueryKeys.language("msa", "acme"), row);
    // A slow pre-transfer read that would answer `published: false`.
    let release: (r: Language) => void = () => {};
    const stale = qc
      .fetchQuery({
        queryKey: languageQueryKeys.language("msa", "acme"),
        queryFn: () => new Promise<Language>((res) => (release = res)),
        staleTime: 0,
      })
      .catch(() => null);
    // Keep the follow-up invalidation from fetching (no observer, no queryFn).
    await pinCachedPublished(qc, "msa", "acme", true);
    release({ ...row, published: false });
    await stale;
    expect(
      qc.getQueryData<Language>(languageQueryKeys.language("msa", "acme"))
        ?.published
    ).toBe(true);
  });

  it("leaves other orgs' caches alone", async () => {
    const qc = makeClient();
    qc.setQueryData(languageQueryKeys.language("msa", "beta"), row);
    await pinCachedPublished(qc, "msa", "acme", true);
    expect(
      qc.getQueryData<Language>(languageQueryKeys.language("msa", "beta"))
        ?.published
    ).toBe(false);
  });
});

// #487 bench round 3 (George): the failure-path re-read after a transfer must
// be a GET that starts after the transfer. fetchQuery joins a read already in
// flight, and one started before the transfer could answer with the
// pre-transfer `published: false`.
describe("fetchLanguageNow (#487)", () => {
  it("doesn't adopt a pre-transfer read that is still in flight", async () => {
    const qc = makeClient();
    const key = languageQueryKeys.language("msa", "acme");
    let release: (r: Language) => void = () => {};
    const stale = qc
      .fetchQuery({
        queryKey: key,
        queryFn: () => new Promise<Language>((res) => (release = res)),
        staleTime: 0,
      })
      .catch(() => null);
    // The post-transfer server answer.
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response(
          JSON.stringify({ name: "msa", document: "# d", published: true }),
          { status: 200 }
        )
      );
    const fresh = await fetchLanguageNow(qc, "msa", "acme");
    expect(fresh.published).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    // The cancelled pre-transfer read answers late; it changes nothing.
    release({ name: "msa", document: "# d", published: false });
    await stale;
    expect(qc.getQueryData<Language>(key)?.published).toBe(true);
  });

  it("rejects when the read fails, so the caller knows it got nothing", async () => {
    const qc = makeClient();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("down", { status: 503 })
    );
    await expect(fetchLanguageNow(qc, "msa", "acme")).rejects.toThrow();
  });
});

// #372: a post-transfer re-read that fails or never returns.
describe("post-transfer re-reads that fail or hang (#372)", () => {
  const vars = {
    key: "arb",
    org: "acme",
    language: "msa",
    cacheOrg: null,
    sessionOrg: "acme",
  };
  const target = languageQueryKeys.language("msa", null);
  const owner = languageQueryKeys.language("arabic", "jordan");
  const ownerRow: Language = {
    name: "arabic",
    document: "# local",
    published: true,
    code: "arb",
  };
  const ok = () =>
    new Response(
      JSON.stringify({
        key: "arb",
        previous_owner: { org: "jordan", language: "arabic" },
      }),
      { status: 200 }
    );
  const fail = () =>
    new Response(JSON.stringify({ error: "stopped" }), { status: 503 });
  const down = () => new Response("down", { status: 503 });
  const run = (qc: QueryClient, timeoutMs = 50) =>
    qc
      .getMutationCache()
      .build(qc, transferLanguageCodeMutationOptions(qc, timeoutMs))
      .execute(vars)
      .catch(() => null);

  it("success + failed re-read: the former owner is pinned unpublished", async () => {
    const qc = makeClient();
    const unwatch = watch(qc, owner, ownerRow);
    mockServer(ok, down);
    await run(qc);
    expect(qc.getQueryData<Language>(owner)?.published).toBe(false);
    unwatch();
  });

  it("failure + failed re-read: the former owner is left alone", async () => {
    const qc = makeClient();
    const unwatch = watch(qc, owner, ownerRow);
    mockServer(fail, down);
    await run(qc);
    expect(qc.getQueryData<Language>(owner)?.published).toBe(true);
    unwatch();
  });

  it("success + failed re-read: a row holding the code that isn't the previous owner is left alone", async () => {
    // Another live copy with the same code (a registry inconsistency): the
    // worker never touched it, so it must not be pinned unpublished.
    const qc = makeClient();
    const other = languageQueryKeys.language("arabic-2", "jordan");
    const unwatch = watch(qc, other, { ...ownerRow, name: "arabic-2" });
    mockServer(ok, down);
    await run(qc);
    expect(qc.getQueryData<Language>(other)?.published).toBe(true);
    unwatch();
  });

  it("success + failed re-read: the previous owner in the user's own org (null cache org) is pinned", async () => {
    const qc = makeClient();
    const own = languageQueryKeys.language("arabic", null);
    const unwatch = watch(qc, own, ownerRow);
    mockServer(
      () =>
        new Response(
          JSON.stringify({
            key: "arb",
            previous_owner: { org: "acme", language: "arabic" },
          }),
          { status: 200 }
        ),
      down
    );
    await run(qc);
    expect(qc.getQueryData<Language>(own)?.published).toBe(false);
    unwatch();
  });

  it("success without a previous owner in the response: nothing is pinned", async () => {
    const qc = makeClient();
    const unwatch = watch(qc, owner, ownerRow);
    mockServer(
      () => new Response(JSON.stringify({ key: "arb" }), { status: 200 }),
      down
    );
    await run(qc);
    expect(qc.getQueryData<Language>(owner)?.published).toBe(true);
    unwatch();
  });

  // A GET that never answers (and ignores its abort signal).
  const hangingGets = (post: () => Response) =>
    vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((_url, init) =>
        (init?.method ?? "GET") === "POST"
          ? Promise.resolve(post())
          : new Promise<Response>(() => {})
      );

  it("a hung re-read of an open row ends at the timeout; the transfer stops pending", async () => {
    const qc = makeClient();
    const unwatch = watch(qc, owner, ownerRow);
    hangingGets(ok);
    const settled = await Promise.race([
      run(qc).then(() => "settled"),
      new Promise((r) => setTimeout(() => r("hung"), 2000)),
    ]);
    expect(settled).toBe("settled");
    expect(qc.isMutating({ mutationKey: TRANSFER_MUTATION_KEY })).toBe(0);
    // Timed out after a success: treated like a failed read.
    expect(qc.getQueryData<Language>(owner)?.published).toBe(false);
    unwatch();
  });

  it("failure + hung re-read of the target: falls back to published", async () => {
    const qc = makeClient();
    const unwatch = watch(qc, target, {
      name: "msa",
      document: "",
      published: false,
    });
    hangingGets(fail);
    const settled = await Promise.race([
      run(qc).then(() => "settled"),
      new Promise((r) => setTimeout(() => r("hung"), 2000)),
    ]);
    expect(settled).toBe("settled");
    expect(qc.getQueryData<Language>(target)?.published).toBe(true);
    unwatch();
  });

  it("fetchLanguageNow rejects with ReadTimeoutError at its limit", async () => {
    const qc = makeClient();
    hangingGets(ok);
    await expect(fetchLanguageNow(qc, "msa", null, 20)).rejects.toBeInstanceOf(
      ReadTimeoutError
    );
  });
});
