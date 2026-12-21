import { describe, expect, it } from "vitest";

import {
  codeOwnership,
  publishedAfterTransfer,
  publishedOnTransferSettle,
  registryKeyOf,
  searchLanguageCodes,
  transferBlockedReason,
} from "@/lib/language-identity";
import type { LanguageRegistryEntry } from "@/types/language";

const entry = (
  over: Partial<LanguageRegistryEntry>
): LanguageRegistryEntry => ({
  key: "arb",
  org: "jordan",
  language: "arabic",
  code: "arb",
  updatedAt: "2026-12-16T00:00:00Z",
  ...over,
});

describe("registryKeyOf", () => {
  it("joins code and variant", () => {
    expect(registryKeyOf("arb", undefined)).toBe("arb");
    expect(registryKeyOf("ind", "dcv")).toBe("ind-dcv");
    expect(registryKeyOf(undefined, "dcv")).toBeNull();
  });
});

describe("codeOwnership (#487)", () => {
  const arabic = { name: "arabic", code: "arb" };

  it("no code → no-code; registry not loaded → unknown", () => {
    expect(codeOwnership({ name: "x" }, "acme", [])).toEqual({
      kind: "no-code",
    });
    expect(codeOwnership(arabic, "acme", undefined)).toEqual({
      kind: "unknown",
      key: "arb",
    });
  });

  it("free, holds, and held elsewhere (other org / same org)", () => {
    expect(codeOwnership(arabic, "jordan", [])).toEqual({
      kind: "free",
      key: "arb",
    });
    expect(codeOwnership(arabic, "jordan", [entry({})])).toEqual({
      kind: "holds",
      key: "arb",
    });
    expect(codeOwnership(arabic, "acme", [entry({})])).toMatchObject({
      kind: "held-elsewhere",
      org: "jordan",
      sameOrg: false,
    });
    expect(
      codeOwnership({ name: "msa", code: "arb" }, "jordan", [entry({})])
    ).toMatchObject({
      kind: "held-elsewhere",
      language: "arabic",
      sameOrg: true,
    });
  });

  it("matches on the variant key, not the bare code", () => {
    const dcv = { name: "indo", code: "ind", variant: "dcv" as const };
    expect(
      codeOwnership(dcv, "acme", [entry({ key: "ind", code: "ind" })])
    ).toEqual({
      kind: "free",
      key: "ind-dcv",
    });
  });
});

describe("searchLanguageCodes", () => {
  const codes = [
    { code: "apc", name: "Levantine Arabic" },
    { code: "arb", name: "Standard Arabic" },
    { code: "ara", name: "Arabana" },
    { code: "swh", name: "Swahili (individual language)" },
  ];

  it("ranks exact code, code prefix, name word, name substring", () => {
    expect(searchLanguageCodes(codes, "arb").map((c) => c.code)).toEqual([
      "arb",
    ]);
    // "ar" is a code prefix of ara/arb (rank 1) and a word prefix of
    // "Levantine Arabic" (rank 2), so apc comes last.
    expect(searchLanguageCodes(codes, "ar").map((c) => c.code)).toEqual([
      "ara",
      "arb",
      "apc",
    ]);
    expect(searchLanguageCodes(codes, "arabic").map((c) => c.code)).toEqual([
      "apc",
      "arb",
    ]);
    expect(searchLanguageCodes(codes, "wahili").map((c) => c.code)).toEqual([
      "swh",
    ]);
  });

  it("caps results and returns the head for an empty query", () => {
    expect(searchLanguageCodes(codes, "", 2)).toHaveLength(2);
    expect(searchLanguageCodes(codes, "zzz")).toEqual([]);
  });
});

describe("publishedAfterTransfer (#487)", () => {
  it("a successful transfer means published, whatever a re-read says", () => {
    expect(publishedAfterTransfer(true, { ok: true, published: false })).toBe(
      true
    );
    expect(publishedAfterTransfer(true, { ok: false })).toBe(true);
  });

  it("after a failure, a successful re-read decides", () => {
    expect(publishedAfterTransfer(false, { ok: true, published: true })).toBe(
      true
    );
    expect(publishedAfterTransfer(false, { ok: true, published: false })).toBe(
      false
    );
  });

  it("after a failure with no readable row, assume published (never unpublish by guess)", () => {
    expect(publishedAfterTransfer(false, { ok: false })).toBe(true);
  });
});

describe("transferBlockedReason (bench round 1)", () => {
  it("refuses while a save (e.g. an autosave started under the open dialog) is in flight", () => {
    expect(
      transferBlockedReason({ transferInFlight: false, mutationsInFlight: 1 })
    ).toMatch(/save/);
  });

  it("refuses a second transfer until the first has settled", () => {
    expect(
      transferBlockedReason({ transferInFlight: true, mutationsInFlight: 0 })
    ).toMatch(/already running/);
  });

  it("allows a transfer when nothing is in flight", () => {
    expect(
      transferBlockedReason({ transferInFlight: false, mutationsInFlight: 0 })
    ).toBeNull();
  });
});

describe("publishedOnTransferSettle (#487 bench round 5)", () => {
  const base = {
    wasPending: true,
    pending: false,
    selected: "msa",
    synced: "msa",
    cachedPublished: true as boolean | undefined,
    current: false,
  };
  it("adopts the pinned value on the falling edge", () => {
    expect(publishedOnTransferSettle(base)).toBe(true);
    expect(
      publishedOnTransferSettle({
        ...base,
        cachedPublished: false,
        current: true,
      })
    ).toBe(false);
  });
  it("does nothing unless the transfer just settled", () => {
    expect(
      publishedOnTransferSettle({ ...base, wasPending: false })
    ).toBeNull();
    expect(publishedOnTransferSettle({ ...base, pending: true })).toBeNull();
  });
  it("does nothing for a language the page hasn't loaded", () => {
    expect(publishedOnTransferSettle({ ...base, synced: "other" })).toBeNull();
    expect(publishedOnTransferSettle({ ...base, synced: null })).toBeNull();
    expect(publishedOnTransferSettle({ ...base, selected: null })).toBeNull();
  });
  it("does nothing without a cached row, or when it already agrees", () => {
    expect(
      publishedOnTransferSettle({ ...base, cachedPublished: undefined })
    ).toBeNull();
    expect(publishedOnTransferSettle({ ...base, current: true })).toBeNull();
  });
});
