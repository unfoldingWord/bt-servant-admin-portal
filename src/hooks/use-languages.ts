import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";

import { publishedAfterTransfer } from "@/lib/language-identity";
import * as languagesApi from "@/lib/languages-api";
import type {
  LanguageCodeTransferResult,
  LanguageOwner,
} from "@/lib/languages-api";
import type {
  Language,
  LanguageVariant,
  OrgDefaultLanguage,
  OrgLanguages,
} from "@/types/language";

// Org is part of every key so a super-admin's cross-org view doesn't collide
// with the same-org cache. `null` is the canonical same-org placeholder.
const keys = {
  languages: (org: string | null) => ["languages", org] as const,
  language: (name: string, org: string | null) =>
    ["languages", name, org] as const,
  // NOT ["languages", "default", org]: `default` is a legal language slug,
  // so that key would collide with the per-language key for a language
  // literally named "default" — the same collision worker#236 avoided by
  // naming the route `languages-default` instead of `languages/default`.
  orgDefault: (org: string | null) => ["languages-default", org] as const,
  // worker#487 — org-less: one registry and one code list for every org.
  registry: ["language-registry"] as const,
  codes: ["language-codes"] as const,
};

function normalize(org?: string | null): string | null {
  return org ?? null;
}

export function useLanguages(org?: string | null) {
  const key = normalize(org);
  return useQuery({
    queryKey: keys.languages(key),
    queryFn: ({ signal }) => languagesApi.listLanguages(signal, key),
  });
}

export function useLanguage(name: string | null, org?: string | null) {
  const key = normalize(org);
  return useQuery({
    queryKey: keys.language(name ?? "", key),
    queryFn: ({ signal }) => languagesApi.getLanguage(name!, signal, key),
    enabled: !!name,
  });
}

export interface LanguageSaveTarget {
  name: string;
  body: {
    label?: string;
    document: string;
    published?: boolean;
    code?: string | null;
    variant?: LanguageVariant | null;
  };
  org: string | null;
}

// Org pinned in the VARIABLES, same rule as the delete/default mutations
// (#286 review rd-2 P2-2). The org-context switch dialog offers "Discard
// and switch" while a save is in flight, so this is a reachable path, not
// a theoretical one: the PUT for org A settles after the ambient key has
// become B, and a closure-read key would invalidate B while leaving A's
// cache holding the pre-save document — a completed save looking lost,
// and the next edit from that stale base overwriting it for real.
export function languageSaveMutationOptions(qc: QueryClient) {
  return {
    mutationFn: ({ name, body, org }: LanguageSaveTarget) =>
      languagesApi.putLanguage(name, body, undefined, org),
    onSuccess: async (saved: Language, { name, org }: LanguageSaveTarget) => {
      // Seed the per-language cache with the saved row rather than only
      // invalidating: an invalidated but inactive detail query keeps serving
      // its PRE-save document, so a later select — auto or manual — paints the
      // old doc, the sync effect pins it, and the next edit saves it back over
      // what we just wrote (grok rd-3). putLanguage returns a full Language
      // (matches getLanguage), so this is the authoritative post-save state,
      // org pinned via the variables.
      //
      // AWAIT the cancel before seeding (TanStack's optimistic-update order):
      // an in-flight getLanguage that settles AFTER setQueryData would write
      // the pre-save document straight back into the cache (grok rd-4).
      await qc.cancelQueries({ queryKey: keys.language(name, org) });
      qc.setQueryData(keys.language(name, org), saved);
      // Upsert the row into the collection cache in the same tick, so a
      // just-created slug is immediately `existing` for the next create.
      // Without this, until the list refetch lands, re-creating the slug
      // classifies as a fresh create and silently overwrites it (grok rd-5).
      // Cancel the list GET first for the same reason as the detail seed: an
      // in-flight `/languages` started before this row existed would settle
      // after the upsert and drop it again (grok rd-6).
      await qc.cancelQueries({ queryKey: keys.languages(org) });
      qc.setQueryData<OrgLanguages>(keys.languages(org), (old) =>
        old
          ? {
              ...old,
              languages: old.languages.some((l) => l.name === saved.name)
                ? old.languages.map((l) => (l.name === saved.name ? saved : l))
                : [...old.languages, saved],
            }
          : old
      );
      void qc.invalidateQueries({ queryKey: keys.languages(org) });
      // A publish, unpublish or code change moves a registry claim (#487).
      void qc.invalidateQueries({ queryKey: keys.registry });
    },
  };
}

export function useSaveLanguage() {
  return useMutation(languageSaveMutationOptions(useQueryClient()));
}

// Note: publish/unpublish flows through useSaveLanguage with the full body
// (always send { label, document, published }). Languages don't need the
// partial-update racing fix that modes use because there's only one
// editable field (the document) — there's no "concurrent slot save" hazard.
//
// If concurrent editing across browser tabs becomes a problem, revisit by
// either (a) loosening the engine PUT contract to make `document` optional
// or (b) introducing optimistic concurrency via etag/version.

// The org travels in the mutation VARIABLES, not in a closure over the
// hook's argument (#286 review): TanStack updates a live mutation's
// options on every re-render, so an org-context switch made while a write
// is in flight would hand the settled callback the NEW org's cache key —
// applying one org's outcome to another org's data. Pinning the target at
// mutate time makes that structurally impossible; the page's dirty-guard
// (which now also gates on these mutations being pending) is the first
// line of defense, this is the second.
export interface LanguageMutationTarget {
  name: string;
  org: string | null;
}

// Built as a standalone options object (and exported) so a test can drive
// the exact wiring the hook uses — proving the request target and the
// cache write both come from the VARIABLES, with no ambient key anywhere
// in the path.
export function languageDeleteMutationOptions(qc: QueryClient) {
  return {
    mutationFn: ({ name, org }: LanguageMutationTarget) =>
      languagesApi.deleteLanguage(name, undefined, org),
    onSuccess: (_data: void, { org }: LanguageMutationTarget) =>
      applyLanguageDeletionToCache(qc, org),
  };
}

export function useDeleteLanguage() {
  return useMutation(languageDeleteMutationOptions(useQueryClient()));
}

// Org default language (#286). Read through its own endpoint rather than
// off the collection's `defaultLanguage` echo: the collection can't
// distinguish "no default" from "this worker predates worker#236", and the
// control must hide itself in the second case instead of asserting the org
// has no default.
//
// `retry: false` — the graceful-absence path already resolves (404/501 →
// `{ supported: false }`), so a rejection here is a genuine failure and
// retrying it three times only delays the panel.
export function useOrgDefaultLanguage(org?: string | null) {
  const key = normalize(org);
  return useQuery({
    queryKey: keys.orgDefault(key),
    queryFn: ({ signal }) => languagesApi.getOrgDefaultLanguage(signal, key),
    retry: false,
  });
}

// Set (`name`) or clear (`null`) the org default. Writes the server's echo
// straight into the cache so the badge and the notice flip immediately —
// waiting for a refetch would leave the control looking inert for a round
// trip — and THEN invalidates, so the optimistic value is reconciled
// against the server rather than trusted indefinitely. Order matters:
// setQueryData first (instant paint), invalidate second (the correction,
// including for the echo-shape guess in `setOrgDefaultLanguage`).
// Same mutate-time pinning as useDeleteLanguage, and for a sharper
// reason: this mutation WRITES to the cache. A super admin who hits "Set
// as default" on org A and switches context to org B before the PUT
// resolves would otherwise see A's result painted into B's cache — B
// showing a default it doesn't have, A never showing the write it made.
export interface OrgDefaultMutationTarget {
  name: string | null;
  org: string | null;
}

export function orgDefaultMutationOptions(qc: QueryClient) {
  return {
    mutationFn: ({ name, org }: OrgDefaultMutationTarget) =>
      languagesApi.setOrgDefaultLanguage(name, undefined, org),
    onSuccess: (data: OrgDefaultLanguage, { org }: OrgDefaultMutationTarget) =>
      applyOrgDefaultToCache(qc, org, data),
  };
}

export function useSetOrgDefaultLanguage() {
  return useMutation(orgDefaultMutationOptions(useQueryClient()));
}

// Cache effects of the two mutations that can move the org default, split
// out of the hooks so they're unit-testable against a real QueryClient
// (same convention as the mode-list helpers in use-prompt-config.ts).
// `org` is the normalized key, never a raw prop.

export function applyOrgDefaultToCache(
  qc: QueryClient,
  org: string | null,
  data: OrgDefaultLanguage
): void {
  // Paint first…
  qc.setQueryData(keys.orgDefault(org), data);
  // …then reconcile. The optimistic value can be a GUESS: worker#236 pins
  // the request shape but not the response envelope, so an unrecognized
  // 2xx body makes `setOrgDefaultLanguage` fall back to the slug we asked
  // for. Without this invalidation that guess would stand until the next
  // page load.
  void qc.invalidateQueries({ queryKey: keys.orgDefault(org) });
  // The notice reads `published` off the collection, so refresh it too — a
  // default set on a row published in another tab would otherwise keep
  // warning "still a draft".
  void qc.invalidateQueries({ queryKey: keys.languages(org) });
}

export function applyLanguageDeletionToCache(
  qc: QueryClient,
  org: string | null
): void {
  void qc.invalidateQueries({ queryKey: keys.languages(org) });
  // #286 — a delete that SUCCEEDS proves this language was not the org
  // default (upstream 409s otherwise). That makes a cached default naming
  // it provably stale: another admin cleared or repointed the default
  // since our last read, and keeping our copy would render the drift
  // warning as a pure cache artifact against a language we just deleted.
  void qc.invalidateQueries({ queryKey: keys.orgDefault(org) });
}

// Exported for unit tests (tests/use-languages-cache.test.ts) so the
// key-collision rule above is asserted, not just commented.
export const languageQueryKeys = keys;

// ---------------------------------------------------------------------------
// Global language registry (worker#487)
// ---------------------------------------------------------------------------

// The ISO list changes only when the worker regenerates its table, so it is
// fetched once per session. Loaded only when the picker needs it (~8k rows).
export function useLanguageCodes(enabled: boolean) {
  return useQuery({
    queryKey: keys.codes,
    queryFn: ({ signal }) => languagesApi.listLanguageCodes(signal),
    enabled,
    staleTime: Infinity,
  });
}

export function useLanguageRegistry() {
  return useQuery({
    queryKey: keys.registry,
    queryFn: ({ signal }) => languagesApi.getLanguageRegistry(signal),
  });
}

// Read a language from the server now, bypassing the cache. Unlike a query's
// refetch(), this rejects when the read fails or times out, so a caller can
// tell a fresh row from the stale cached one. The result also lands in the
// cache. (If something else cancels this read, fetchQuery resolves with the
// cached row instead; nothing does while a transfer is settling.)
//
// It cancels any read of the row already in flight first: fetchQuery would
// otherwise join that read, and one that started before a transfer finished
// could answer with the pre-transfer row (bench round 3, George).
export async function fetchLanguageNow(
  qc: QueryClient,
  name: string,
  org: string | null,
  timeoutMs: number = REREAD_TIMEOUT_MS
): Promise<Language> {
  await qc.cancelQueries({ queryKey: keys.language(name, org), exact: true });
  return qc.fetchQuery({
    queryKey: keys.language(name, org),
    queryFn: ({ signal }) =>
      withTimeout(signal, timeoutMs, (s) =>
        languagesApi.getLanguage(name, s, org)
      ),
    staleTime: 0,
    // Run even while the browser reports offline: a paused fetch would never
    // start its timer and could hold a transfer pending (#372 review).
    networkMode: "always",
  });
}

// How long a post-transfer re-read may take (#372). The transfer counts as
// pending until its re-reads finish, and saves on every open Languages page
// wait for it, so a read that never returns must not hold them forever.
export const REREAD_TIMEOUT_MS = 10_000;

/** A read abandoned after its time limit (#372). */
export class ReadTimeoutError extends Error {
  constructor(ms: number) {
    super(
      `The language didn't load within ${Math.round(ms / 1000)} seconds. Select it again to reload.`
    );
    this.name = "ReadTimeoutError";
  }
}

// Run `run` with a signal that aborts when `parent` does or after `ms`, and
// reject at `ms` even if the request ignores the abort.
async function withTimeout<T>(
  parent: AbortSignal,
  ms: number,
  run: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(parent.reason);
  if (parent.aborted) ctrl.abort(parent.reason);
  else parent.addEventListener("abort", onAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new ReadTimeoutError(ms);
      ctrl.abort(err);
      reject(err);
    }, ms);
  });
  try {
    return await Promise.race([run(ctrl.signal), timedOut]);
  } finally {
    clearTimeout(timer);
    parent.removeEventListener("abort", onAbort);
  }
}

// After a transfer, make the cached row for the target agree with the
// `published` the page decided, before the page stops blocking saves (bench
// round 2, Frank). The page re-reads its local state from this cache when the
// language is opened again; if a slow or failed refetch left the pre-transfer
// `published: false` there, leaving and reopening the language would reload
// it, and the next save would unpublish it and free the code.
//
// Order matters: cancel first, so a read that started before the transfer
// can't land afterwards and put the old value back; then write; then start a
// fresh read, whose answer comes from after the transfer.
export async function pinCachedPublished(
  qc: QueryClient,
  name: string,
  org: string | null,
  published: boolean
): Promise<void> {
  // A failed cancel must not skip the write: the page takes `published` from
  // this row when the transfer settles (bench round 5, George low).
  await qc
    .cancelQueries({ queryKey: keys.language(name, org), exact: true })
    .catch(() => {});
  await qc
    .cancelQueries({ queryKey: keys.languages(org), exact: true })
    .catch(() => {});
  qc.setQueryData<Language>(keys.language(name, org), (old) =>
    old ? { ...old, published } : old
  );
  qc.setQueryData<OrgLanguages>(keys.languages(org), (old) =>
    old
      ? {
          ...old,
          languages: old.languages.map((l) =>
            l.name === name ? { ...l, published } : l
          ),
        }
      : old
  );
  void qc.invalidateQueries({
    queryKey: keys.language(name, org),
    exact: true,
  });
  void qc.invalidateQueries({ queryKey: keys.languages(org), exact: true });
}

export interface LanguageCodeTransfer {
  key: string;
  /** The org that gets the code (sent to the worker). */
  org: string;
  language: string;
  /**
   * The org part of the page's cache keys for this language: the context org,
   * or null for the user's own org. Not always equal to `org`.
   */
  cacheOrg: string | null;
  /** The signed-in user's org: what a null cache org stands for. */
  sessionOrg: string | null;
}

// One key for every transfer mutation, so any page instance can see one is
// pending (useIsMutating), including a page mounted after it started.
export const TRANSFER_MUTATION_KEY = ["language-transfer"] as const;

// Is a transfer of this language (in this cache org) pending? For
// useIsMutating's predicate.
export function isTransferOf(
  variables: unknown,
  language: string | null,
  cacheOrg: string | null
): boolean {
  const v = variables as Partial<LanguageCodeTransfer> | undefined;
  return (
    language !== null && v?.language === language && v.cacheOrg === cacheOrg
  );
}

// The [name, cacheOrg] of each language detail row a page is watching, other
// than the transfer's target.
function activeOtherLanguageRows(
  qc: QueryClient,
  v: LanguageCodeTransfer
): [string, string | null][] {
  const rows: [string, string | null][] = [];
  for (const q of qc
    .getQueryCache()
    .findAll({ queryKey: ["languages"], type: "active" })) {
    const [, name, org] = q.queryKey;
    if (q.queryKey.length !== 3 || typeof name !== "string") continue;
    if (org !== null && typeof org !== "string") continue;
    if (name === v.language && org === v.cacheOrg) continue;
    rows.push([name, org]);
  }
  return rows;
}

// An open row's re-read failed or timed out (#372). If the transfer succeeded
// and this row is the copy the worker says it unpublished, say so: a stale
// `published: true` would make every save on it conflict (409) until it was
// reselected. Only that copy: another row that merely holds the code may be
// live (the worker never touched it), and pinning it false would let its
// next save unpublish it (#374 review). After a failed transfer, or when the
// worker named no previous owner, leave the row: a stale `true` loses nothing.
async function afterFailedReread(
  qc: QueryClient,
  name: string,
  org: string | null,
  previousOwner: LanguageOwner | null,
  sessionOrg: string | null
): Promise<void> {
  if (!previousOwner) return;
  if (name !== previousOwner.language) return;
  if ((org ?? sessionOrg) !== previousOwner.org) return;
  await pinCachedPublished(qc, name, org, false).catch(() => {});
}

// Everything that must happen after a transfer happens here, in the
// mutation's own handlers, not in the page that started it (bench round 4,
// Frank): the page can be left and reopened while a transfer runs, and a
// reopened page would never hear from a handler on the old one. TanStack
// awaits these handlers before the mutation stops being pending, so a page
// that waits on the pending state reads a cache that already agrees.
export function transferLanguageCodeMutationOptions(
  qc: QueryClient,
  // Tests shorten it; the app uses the default.
  rereadTimeoutMs: number = REREAD_TIMEOUT_MS
) {
  return {
    mutationKey: TRANSFER_MUTATION_KEY,
    mutationFn: ({ key, org, language }: LanguageCodeTransfer) =>
      languagesApi.transferLanguageCode(key, { org, language }),
    onSettled: async (
      data: LanguageCodeTransferResult | undefined,
      error: unknown,
      v: LanguageCodeTransfer
    ) => {
      void qc.invalidateQueries({ queryKey: keys.registry });
      // Evict rows nobody is watching (the former owner, typically). Invalidate
      // alone only marks them stale: returning to one would serve its cached
      // `published: true` to the page's one-time sync, and its next save would
      // try to reclaim the code (bench round 1, Frank #2).
      qc.removeQueries({ queryKey: ["languages"], type: "inactive" });
      // A failed transfer may still have published the target (the worker
      // stops partway), so re-read it; a success needs no re-read.
      let reread: { ok: true; published: boolean } | { ok: false } = {
        ok: false,
      };
      if (error) {
        try {
          const row = await fetchLanguageNow(
            qc,
            v.language,
            v.cacheOrg,
            rereadTimeoutMs
          );
          reread = { ok: true, published: row.published === true };
        } catch {
          // Leave ok: false; publishedAfterTransfer decides.
        }
      }
      const published = publishedAfterTransfer(!error, reread);
      await pinCachedPublished(qc, v.language, v.cacheOrg, published).catch(
        () => {}
      );
      // Re-read every other row a page is showing, before the mutation stops
      // pending. The former owner can be open (left through "Leave anyway",
      // then selected mid-transfer) with the pre-transfer `published: true`;
      // the worker has made it a draft. Pages take `published` from the cache
      // when a transfer settles, so this read must land first, or the former
      // owner's next save asks to publish and gets a 409 (bench round 5, Frank).
      // Each read is time-limited (#372), so the transfer can't stay pending
      // on one that never returns.
      await Promise.all(
        activeOtherLanguageRows(qc, v).map(([name, org]) =>
          fetchLanguageNow(qc, name, org, rereadTimeoutMs).catch(() =>
            afterFailedReread(
              qc,
              name,
              org,
              error ? null : (data?.previousOwner ?? null),
              v.sessionOrg
            )
          )
        )
      );
      void qc.invalidateQueries({ queryKey: ["languages"] });
    },
  };
}

export function useTransferLanguageCode() {
  const qc = useQueryClient();
  return useMutation(transferLanguageCodeMutationOptions(qc));
}
