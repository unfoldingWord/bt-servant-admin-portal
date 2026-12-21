// worker#487 — what the language page says about a language's code and who
// holds it in the global registry. Pure, so the copy decisions are testable
// without rendering.
import type {
  Language,
  LanguageRegistryEntry,
  LanguageVariant,
} from "@/types/language";

/** The registry key: "arb", or "ind-dcv" with the DCV variant. */
export function registryKeyOf(
  code: string | undefined,
  variant: LanguageVariant | undefined
): string | null {
  if (!code) return null;
  return variant ? `${code}-${variant}` : code;
}

export type CodeOwnership =
  /** No code set: the language works for this org only. */
  | { kind: "no-code" }
  /** The registry hasn't loaded (or failed); say nothing about ownership. */
  | { kind: "unknown"; key: string }
  /** This language holds the key. */
  | { kind: "holds"; key: string }
  /** Nobody holds the key; publishing this language would claim it. */
  | { kind: "free"; key: string }
  /** Another language (in this org or another) holds the key. */
  | {
      kind: "held-elsewhere";
      key: string;
      org: string;
      language: string;
      sameOrg: boolean;
    };

export function codeOwnership(
  language: Pick<Language, "name" | "code" | "variant">,
  org: string,
  entries: readonly LanguageRegistryEntry[] | undefined
): CodeOwnership {
  const key = registryKeyOf(language.code, language.variant);
  if (!key) return { kind: "no-code" };
  if (!entries) return { kind: "unknown", key };
  const entry = entries.find((e) => e.key === key);
  if (!entry) return { kind: "free", key };
  if (entry.org === org && entry.language === language.name) {
    return { kind: "holds", key };
  }
  return {
    kind: "held-elsewhere",
    key,
    org: entry.org,
    language: entry.language,
    sameOrg: entry.org === org,
  };
}

/**
 * Codes matching a search, best first: exact code, then code prefix, then
 * name word-prefix, then name substring. Capped, because the list has ~8k
 * rows and nobody scrolls past the first screen of a search.
 */
export function searchLanguageCodes<T extends { code: string; name: string }>(
  codes: readonly T[],
  query: string,
  limit = 50
): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return codes.slice(0, limit);
  const rank = (c: T): number => {
    const name = c.name.toLowerCase();
    if (c.code === q) return 0;
    if (c.code.startsWith(q)) return 1;
    if (name.split(/[\s(),-]+/).some((w) => w.startsWith(q))) return 2;
    if (name.includes(q)) return 3;
    return 4;
  };
  return codes
    .map((c) => ({ c, r: rank(c) }))
    .filter(({ r }) => r < 4)
    .sort((a, b) => a.r - b.r || a.c.code.localeCompare(b.c.code))
    .slice(0, limit)
    .map(({ c }) => c);
}

/**
 * The `published` flag the page should assume after a code transfer to the
 * selected language, before its next save.
 *
 * - The transfer succeeded: the worker's 200 means this language is published
 *   and owns the code, so true. A re-read could only be older than that.
 * - It failed: the worker may have stopped after publishing this language, so
 *   the request's failure says nothing either way. Use a re-read that actually
 *   succeeded. If that read failed too, assume published. Wrongly assuming
 *   "published" means the page's saves get a 409 naming the owner and write
 *   nothing (document edits included) until the super admin runs the
 *   transfer again, which the still-showing Transfer button allows. Wrongly
 *   assuming "unpublished" would silently unpublish the language and give the
 *   code back. The first is recoverable on the page; the second isn't.
 */
export function publishedAfterTransfer(
  succeeded: boolean,
  reread: { ok: true; published: boolean } | { ok: false }
): boolean {
  if (succeeded) return true;
  return reread.ok ? reread.published : true;
}

/**
 * Why a code transfer must not start now, or null when it may. A second
 * transfer must wait for the first to settle (re-read included), and any
 * in-flight save must land first: an autosave carries the `published: false`
 * the page knew before the transfer, so landing after it would unpublish the
 * target and free the code it just took.
 */
/**
 * The `published` value a Languages page should hold once a transfer settles,
 * or null to leave it alone. Called during render when the transfer's pending
 * state changes, so the corrected value is in place before any effect (the
 * autosave above all) runs in that commit (bench round 5, Frank and George).
 * Only acts on a falling edge, for the language the page has loaded, and only
 * from the cached row the transfer's handlers pinned.
 */
export function publishedOnTransferSettle(s: {
  wasPending: boolean;
  pending: boolean;
  selected: string | null;
  synced: string | null;
  cachedPublished: boolean | undefined;
  current: boolean;
}): boolean | null {
  if (!s.wasPending || s.pending) return null;
  if (s.selected === null || s.synced !== s.selected) return null;
  if (s.cachedPublished === undefined) return null;
  return s.cachedPublished === s.current ? null : s.cachedPublished;
}

/** A transfer refused before it started (nothing ran), with the reason. */
export class TransferBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransferBlockedError";
  }
}

export function transferBlockedReason(state: {
  transferInFlight: boolean;
  mutationsInFlight: number;
}): string | null {
  if (state.transferInFlight) return "A transfer is already running.";
  if (state.mutationsInFlight > 0) {
    return "Wait for the save to finish, then run the transfer.";
  }
  return null;
}
