import { handleApiKeys, isApiKeysPath } from "./api-keys";
import type { Env } from "./helpers";
import {
  crossOrgForbidden,
  discardBody,
  engineFetch,
  errorResponse,
  invalidModeNameResponse,
  invalidOrg,
  isPathShapedOrg,
  safeDecode,
} from "./helpers";
import {
  contractOrgModeRights,
  expandOrgModeRights,
  grantModeSlugToUser,
  revokeModeSlugFromUser,
  type MigrationRecord,
  type RightsField,
} from "./rights-migration";
import type { LanguageRights, SessionData } from "./types";
import {
  handleModeShareCode,
  SHARE_CODE_PATH,
  shareCodeError,
  shareCodeInvalidModeName,
} from "./share-config";
import { SHARE_CODE_ERRORS } from "@/lib/mode-share-code-wire";

// `undefined` is the back-compat default for users predating the rights
// system (and for fields the worker hasn't lazy-migrated into yet — see
// worker/auth.ts) — treated as full access. Same rule on the client
// (src/lib/permissions.ts) so the UI matches the BFF gate.
function hasRights(rights: LanguageRights | undefined, name: string): boolean {
  if (rights === undefined || rights === "*") return true;
  return rights.includes(name);
}

type ResourceKind = "language" | "mode";
type RightsVerb = "edit" | "publish";

function rightsFor(
  session: SessionData,
  kind: ResourceKind,
  verb: RightsVerb
): LanguageRights | undefined {
  if (kind === "language") {
    const explicit =
      verb === "edit"
        ? session.language_edit_rights
        : session.language_publish_rights;
    if (explicit !== undefined) return explicit;
    // Partner-aware deny: if the OTHER verb is explicit, this verb's
    // unset state is a deliberate gap, not legacy-full. Without this,
    // an admin who grants `language_edit_rights = ["spanish"]` and
    // leaves `language_publish_rights` unset would silently give the
    // user full publish access (undefined → legacy full via the
    // pre-#181 hasRights rule) — the opposite of what the dialog UI
    // signals. Only when BOTH verbs are unset do we fall back to the
    // legacy `language_rights` bit (worker/auth.ts lazy migration
    // mirror — preserves access for pre-#181 shepherds until they're
    // re-saved through the new dialog).
    const partner =
      verb === "edit"
        ? session.language_publish_rights
        : session.language_edit_rights;
    if (partner !== undefined) return [];
    return session.language_rights;
  }
  // Modes: returning `undefined` here would translate to "legacy full
  // access" via hasRights — same partner-aware footgun. The mode-
  // baseline gate above catches the truly-legacy (both undefined) case
  // and returns 403; everywhere downstream, `undefined` for one mode
  // verb means "no rights for this verb," not legacy full.
  const own =
    verb === "edit" ? session.mode_edit_rights : session.mode_publish_rights;
  return own ?? [];
}

const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// Proxy helper — forwards request to Engine API
// ---------------------------------------------------------------------------

async function proxyToEngine(
  request: Request,
  env: Env,
  enginePath: string,
  allowedMethods: string[],
  // Optional pre-parsed body. The verb-perms gate consumes the body to
  // diff against current state; passing it back in here avoids a
  // double-read (request bodies are one-shot streams).
  parsedBody?: unknown
): Promise<Response> {
  if (!allowedMethods.includes(request.method)) {
    return errorResponse("Method not allowed", 405);
  }

  const headers: Record<string, string> = {};

  let body: string | undefined;
  if (request.method === "PUT" || request.method === "POST") {
    headers["Content-Type"] = "application/json";
    if (parsedBody !== undefined) {
      body = JSON.stringify(parsedBody);
    } else {
      try {
        body = JSON.stringify(await request.json());
      } catch {
        return errorResponse("Invalid JSON", 400);
      }
    }
  }

  const engineRes = await engineFetch(env, enginePath, {
    method: request.method,
    headers,
    body,
  });

  // Pass through the engine response as-is
  return new Response(engineRes.body, {
    status: engineRes.status,
    headers: { "Content-Type": "application/json" },
  });
}

// ---------------------------------------------------------------------------
// Verb-perms gate (#181) — language + mode PUT/DELETE authorization
// ---------------------------------------------------------------------------

// PUT body shape we diff against current state. Both languages and modes
// share `document` and `published`; modes additionally carry `label`,
// `description` and `requires_group`. We treat every one of those
// editorial fields as an edit signal so a future `{label: "new"}` PUT for
// languages stays on the edit gate even though today's portal only sends
// `document`.
interface ResourceShape {
  // Canonical slug from the engine's admin view. The rename arm's
  // preflights compare it against URL/body slugs — the engine resolves
  // slugs through aliases (findModeBySlug honors aliases, engine #284),
  // so the addressed slug and the mode's canonical name can differ.
  name?: string;
  document?: string;
  label?: string;
  description?: string;
  published?: boolean;
  // #209 group-chat gate. MUST be modelled here: a field the diff cannot
  // see is a field that ANY caller who cleared the early-deny changes for
  // free (a publish-only shepherd, say), because the diff then computes
  // zero required verbs. This worker is the only enforcement point — the
  // engine takes one shared admin token and has no per-user identity — so
  // an unmodelled field is an unguarded one.
  requires_group?: boolean;
  // #311 (part 2) / #328 first-contact welcome copy. Same rule as
  // `requires_group`: it is end-user-facing authored text, so changing it is
  // an EDIT. Before #328 it was absent from this shape, and a PUT that changed
  // only this field computed zero required verbs — a publish-only shepherd
  // could rewrite the welcome by hand-crafting the request.
  welcome_message?: string;
  // #328 — the other two unmodelled fields the engine accepts on this route.
  // The portal never sends either (it sends `document`, and aliases move only
  // through `_rename` / `_clone` / `_retire`), so their mere PRESENCE in a body
  // is enough to demand edit rights; there is no re-assertion path that would
  // make a value comparison necessary. Left unmodelled they were free hits for
  // anyone past the early deny: `overrides` makes the engine's
  // `mergeContentFields` discard the stored document and serve the caller's
  // prompt slots instead, and `aliases: []` drops every slug a mode still
  // answers to.
  overrides?: unknown;
  aliases?: string[];
  // worker#487 — a language's ISO 639-3 `code` and `variant` ("dcv"). They
  // decide which global registry key a published language holds, so changing
  // either is an EDIT: left unmodelled, a publish-only shepherd could recode a
  // language (and move the org's claim on a code) without edit rights, the
  // same lesson as `requires_group` above. `null` clears a field upstream.
  code?: string | null;
  variant?: string | null;
}

// Tri-state resource lookup — the single copy of the engine GET +
// envelope unwrap (rd-4 review: the preflights and the PUT gate's
// current-state read had drifted into near-duplicates of it). Callers
// layer their own error semantics on top.
//
// Deliberately does NOT catch: a thrown fetch (network) or a malformed
// 2xx body (json parse) PROPAGATES. The PUT gate has always let those
// surface as a request failure — swallowing them here would widen its
// creation-semantics fallback and let an edit-only shepherd unpublish a
// live mode during an engine blip (rd-5 review). preflightMode adds its
// own catch to map throws to fail-closed "error".
type ResourceState =
  | { status: "found"; mode: ResourceShape }
  | { status: "missing" }
  | { status: "error" };

async function fetchResourceState(
  env: Env,
  kind: ResourceKind,
  org: string,
  name: string
): Promise<ResourceState> {
  // Takes the RAW org and encodes here (#253 review): callers used to
  // disagree — the rename preflights passed the pre-encoded handleConfig
  // local while gateConfigMutation passed raw resolved.org, so a
  // slash-named org's PUT gate looked up /orgs/team/alpha/... and the
  // engine's 404 silently rerouted the mutation to creation semantics.
  const enginePath =
    kind === "language"
      ? `/api/v1/admin/orgs/${encodeURIComponent(org)}/languages/${encodeURIComponent(name)}`
      : `/api/v1/admin/orgs/${encodeURIComponent(org)}/modes/${encodeURIComponent(name)}`;
  const res = await engineFetch(env, enginePath);
  if (!res.ok) {
    // Release the unread error body before the early return.
    await discardBody(res);
    return res.status === 404 ? { status: "missing" } : { status: "error" };
  }
  const data = (await res.json()) as Record<string, unknown>;
  // Engine wraps in { org, language|mode: {...} } — mirror of the
  // unwrap logic in src/lib/languages-api.ts + src/lib/config-api.ts.
  const wrapped = kind === "language" ? data.language : data.mode;
  const mode =
    wrapped && typeof wrapped === "object"
      ? (wrapped as ResourceShape)
      : (data as ResourceShape);
  return { status: "found", mode };
}

// Preflight lookup for the rename arm. Unlike the PUT gate's current-
// state read (whose error-collapses-to-null is deliberately lax — the
// gate falls through to stricter creation semantics), the preflights
// are SECURITY checks and must fail CLOSED: a transient engine 5xx during the
// collision check must abort the rename, not read as "slug is free"
// and reopen the escalation window it guards (rd-3 review). A found
// mode whose payload lacks a string `name` is treated as an error for
// the same reason — the canonical-name comparisons are the checks, and
// a response-shape drift must disable the rename, not the guards
// (rd-4 review). Distinguishing 404 from other failures also keeps the
// error contract honest — "missing" is the only case reported as 404.
type ModePreflight =
  | { status: "found"; mode: ResourceShape & { name: string } }
  | { status: "missing" }
  | { status: "error" };

async function preflightMode(
  env: Env,
  org: string,
  name: string
): Promise<ModePreflight> {
  let state: ResourceState;
  try {
    state = await fetchResourceState(env, "mode", org, name);
  } catch {
    return { status: "error" };
  }
  if (state.status !== "found") return state;
  if (typeof state.mode.name !== "string") return { status: "error" };
  return {
    status: "found",
    mode: state.mode as ResourceShape & { name: string },
  };
}

// Diff a PUT body against current engine state to determine which verb
// rights the caller needs. The portal sends the full resource on every
// PUT — document and published both present even for an autosave that
// only changed the document — so naive presence-based intent doesn't
// work. We compare values to compute the actual diff.
//
// Creation case (`current === null`): treat any editorial field as an
// edit, and only require publish if `published: true` is being set
// (since the engine's create-default is unpublished).
//
// `requires_group` (#209) maps to the EDIT verb, not to a verb of its
// own: it is mode configuration, and the portal gates its switch on the
// same `canEditSelected` predicate that gates the document. Publish is
// deliberately NOT sufficient — flipping group-visibility changes which
// surfaces offer the mode, which is an authoring decision.
function computeRequiredVerbsForPut(
  body: ResourceShape,
  current: ResourceShape | null
): RightsVerb[] {
  const isCreate = current === null;
  // Engine rows predating the `published` field may omit it on read.
  // Coerce undefined → false so an edit-only autosave that sends
  // `published: false` against such a row doesn't spuriously demand
  // publish rights (false !== undefined would otherwise trigger).
  const currentPublished = current?.published ?? false;
  // Same coercion, same reason: every mode row created before #209 omits
  // `requires_group` on read, while the portal now re-asserts the flag
  // pair explicitly on EVERY PUT. Without the `?? false`, an ordinary
  // document autosave carrying `requires_group: false` would read as a
  // change against such a row and demand edit rights on a request that
  // changes nothing.
  const currentRequiresGroup = current?.requires_group ?? false;
  const docChanged =
    body.document !== undefined &&
    (isCreate || body.document !== current.document);
  const labelChanged =
    body.label !== undefined && (isCreate || body.label !== current.label);
  const descChanged =
    body.description !== undefined &&
    (isCreate || body.description !== current.description);
  const publishChanged =
    body.published !== undefined &&
    (isCreate ? body.published === true : body.published !== currentPublished);
  // On create, mirror the `published` shape — the engine's create-default
  // is `false`, so only `requires_group: true` is a change. This arm is
  // near-inert in practice: a create already carries a `document`, which
  // demands edit on its own. It matters for the one shape that doesn't —
  // a bodyless-document create that sets the flag — and it keeps the
  // create/update semantics from disagreeing about what the flag means.
  const requiresGroupChanged =
    body.requires_group !== undefined &&
    (isCreate
      ? body.requires_group === true
      : body.requires_group !== currentRequiresGroup);
  // #328 — same shape as `description`: the portal re-asserts the stored
  // value verbatim on every PUT (or omits it when unset), so only a genuine
  // rewrite — including a clear, sent as '' against a stored value — reads
  // as a change.
  const welcomeChanged =
    body.welcome_message !== undefined &&
    (isCreate || body.welcome_message !== current.welcome_message);
  // #328 — presence, not difference. The portal sends neither field on this
  // route, so anything carrying one is rewriting mode content or its slug set
  // by hand, which is an authoring act whatever the stored value happens to be.
  const contentFieldPresent =
    body.overrides !== undefined || body.aliases !== undefined;
  // worker#487 — compared as "value or null" so an autosave that omits the
  // fields, or re-asserts the stored value, reads as no change.
  const identityChanged =
    (body.code !== undefined &&
      (body.code ?? null) !== (current?.code ?? null)) ||
    (body.variant !== undefined &&
      (body.variant ?? null) !== (current?.variant ?? null));

  const verbs: RightsVerb[] = [];
  if (
    docChanged ||
    labelChanged ||
    descChanged ||
    requiresGroupChanged ||
    welcomeChanged ||
    contentFieldPresent ||
    identityChanged
  ) {
    verbs.push("edit");
  }
  // worker#487 — recoding a PUBLISHED language moves its claim in the global
  // registry: it reserves the new code against every other org and frees the
  // old one. That is a publishing act, so it needs publish rights as well.
  if (publishChanged || (identityChanged && currentPublished)) {
    verbs.push("publish");
  }
  return verbs;
}

// Authorization gate for PUT/DELETE on /api/config/{languages,modes}/{name}.
// Returns `{ ok: true }` to proceed (with optional `parsedBody` when the
// gate already consumed it), or `{ error: Response }` to reject.
//
// Order of checks:
//   1. crossOrg (super-admin viewing another org's config) — bypass
//      per-row gates; shepherd rights are home-org-scoped and don't
//      translate. Same carve-out as the pre-#181 language gate.
//   2. hasAdminPowers — bypasses the gate for BOTH kinds (#249 option
//      4, joint pick by Ian + Elsy). Languages used to be the
//      exception: per-row rights bound admins too (PR #185 review),
//      which left drafts invisible-and-uneditable to the very people
//      who administer the org (#247, #249) while modes had trumped
//      since pre-#181. Per-row rights were always aimed at NON-admin
//      shepherds, and an admin can self-grant any language right at
//      will, so the asymmetry bought no security — only a workflow
//      speed bump and a first-draft deadlock. Non-admin shepherds are
//      untouched: checks 3–6 still decide every write they make.
//   3. Mode-baseline gate (modes only) — non-admin with both
//      mode_*_rights unset → 403, preserving pre-#181 admin-only for
//      legacy users. Escape by admin-granting at least one explicit
//      mode verb in the new dialog.
//   4. Early-deny — if the caller has zero rights on this row across
//      both verbs, reject before consuming the body. Keeps bodyless
//      probes (DELETE, GET-with-method-override, malformed PUTs) on
//      the 403 path rather than a downstream 400. No exemptions:
//      everyone reaching this check is a non-admin (check 2 returned
//      for the rest), and no PUT diff can let a zero-rights non-admin
//      through.
//   5. DELETE → requires BOTH edit + publish on the row. Deletion is
//      strictly more destructive than either alone.
//   6. PUT → diff body vs current and require the union of verbs the
//      diff implies. `edit` when any editorial field changed — document,
//      label, description, the #209 `requires_group` flag or the #328
//      `welcome_message` — and also when the body merely CARRIES
//      `overrides` or `aliases`, which the portal never sends on this
//      route (#328). `publish` when the published flag flipped. Every
//      field the engine accepts here is now modelled; anything added to
//      the engine's mode schema must be added above too, or it lands
//      unguarded. No carve-outs: the #247
//      admin-bootstrap-create exception (and its creator auto-grant)
//      is deleted in #249 — check 2 subsumes it, so creating an org's
//      first language draft is now an ordinary admin write instead of
//      a probe-gated special case.
async function gateConfigMutation(
  request: Request,
  env: Env,
  session: SessionData,
  org: string,
  kind: ResourceKind,
  name: string,
  crossOrg: boolean
): Promise<{ ok: true; parsedBody?: ResourceShape } | { error: Response }> {
  if (crossOrg) return { ok: true };

  // Admin trumps per-row rights for modes AND languages (#249). Rights
  // scope non-admin shepherds; admins administer the whole org's config
  // in both kinds. Returning here skips the PUT body parse and the
  // existence/diff probe, so an admin language PUT costs one engine
  // fetch instead of two — the same shape mode PUTs have always had.
  if (hasAdminPowers(session)) return { ok: true };

  // Modes had no per-row rights pre-#181 — the gate was admin-only. The
  // "undefined === legacy full access" rule that languages inherit from
  // the original per-row `language_rights` field would silently widen
  // mode access to every non-admin if applied here. Keep the pre-#181
  // admin-only baseline for any non-admin without an explicit mode
  // grant; the new dialog must set at least one of mode_edit_rights /
  // mode_publish_rights to escape this baseline.
  if (
    kind === "mode" &&
    session.mode_edit_rights === undefined &&
    session.mode_publish_rights === undefined
  ) {
    return { error: errorResponse("Forbidden", 403) };
  }

  // Early-deny: if the caller has zero rights on this row across both
  // verbs, no PUT diff can let them through. Rejecting before reading
  // the body keeps the gate side-effect-free in the impossible case and
  // preserves the pre-#181 same-org "restricted shepherd → 403 on any
  // unauthorized row" behavior even for bodyless probes.
  if (
    !hasRights(rightsFor(session, kind, "edit"), name) &&
    !hasRights(rightsFor(session, kind, "publish"), name)
  ) {
    return { error: errorResponse("Forbidden", 403) };
  }

  if (request.method === "DELETE") {
    if (
      !hasRights(rightsFor(session, kind, "edit"), name) ||
      !hasRights(rightsFor(session, kind, "publish"), name)
    ) {
      return { error: errorResponse("Forbidden", 403) };
    }
    return { ok: true };
  }

  if (request.method === "PUT") {
    let body: ResourceShape;
    try {
      body = (await request.json()) as ResourceShape;
    } catch {
      return { error: errorResponse("Invalid JSON", 400) };
    }
    // Tri-state lookup. A thrown fetch or malformed 2xx body PROPAGATES
    // and fails the request, exactly as on main (rd-5 review; pinned by
    // test) — do not add a catch here. An "error" status collapses to
    // null for the verb diff, treating the PUT as a creation, which is
    // conservative (every editorial field present demands edit;
    // published: true demands publish).
    const state = await fetchResourceState(env, kind, org, name);
    const current = state.status === "found" ? state.mode : null;
    const denied = computeRequiredVerbsForPut(body, current).some(
      (verb) => !hasRights(rightsFor(session, kind, verb), name)
    );
    if (denied) {
      return { error: errorResponse("Forbidden", 403) };
    }
    return { ok: true, parsedBody: body };
  }

  return { ok: true };
}

// ---------------------------------------------------------------------------
// Config route handler
// ---------------------------------------------------------------------------

// "Has admin powers" — true for org admins AND for super admins. Mirrors
// the principle in worker/admin.ts that isSuperAdmin trumps isAdmin: a
// super admin who self-demoted isAdmin (allowed; they retain cross-org
// powers via super) still needs to be able to mutate prompt configuration,
// not just /api/admin/users. Without this, the super-admin partial-power
// state would be inconsistent across the worker.
function hasAdminPowers(session: SessionData): boolean {
  return session.isAdmin || (session.isSuperAdmin ?? false);
}

// Mutations on org-wide prompt-overrides are admin-only. The trusted-portal
// model (single shared ADMIN_API_TOKEN upstream, no per-user identity on
// admin paths) means this worker is the only enforcement point — without
// this gate, any authenticated user in the org could rewrite or delete the
// org's prompt-overrides via direct fetch. GET stays open because the
// payload carries no sensitive data beyond the org's prompt configuration.
//
// Modes used to share this gate but now have their own per-mode verb-perms
// gate (gateConfigMutation), so non-admin mode shepherds can edit/publish
// modes they hold rights on.
function isAdminMutation(method: string, session: SessionData): boolean {
  return (method === "PUT" || method === "DELETE") && !hasAdminPowers(session);
}

// Org targeting via ?org=<slug>.
//
// `?org=<caller's own org>` is semantically a same-org request for ANY
// caller, so it resolves like the param was absent (#247: the user
// dialogs always scope their language/mode list fetches to the target
// user's org, which for org admins is their own org — rejecting it
// broke those fetches with a 403 for every non-super-admin). The match
// is EXACT (post-trim), deliberately: org identity must mean one thing
// inside the worker, and worker/admin.ts compares orgs exactly. The
// portal only ever sends org values read back from stored records
// (session.org, user.org), so the strings are byte-identical on every
// legitimate same-org path; a case-variant is either a genuinely
// distinct org (KV keys are case-sensitive) or a probe, and both must
// stay loud/cross-org rather than silently retarget to session.org.
// (src/lib/language-bootstrap-gate.ts lowercases for CTA *wording* on
// free-text input — a display decision, not an authz one.)
//
// A different org stays super-admin only, and rejects loud rather
// than silently falling back to session.org so a UI bug or hostile
// probe surfaces visibly instead of masquerading as a same-org
// request.
//
// `crossOrg` reflects whether the resolved target differs from the
// caller's home org — not merely whether the param was present. A super
// admin sending `?org=<their own org>` is semantically a same-org
// request, so language_rights remain enforced. Without this discriminator
// a restricted-shepherd super admin could bypass their own org's
// language_rights by adding a self-referential `?org=` (Frank, PR #185
// review).
/** Why `resolveOrg` refused; `orgErrorResponse` maps it. */
export type OrgResolutionError =
  | "invalid-org-param"
  | "cross-org-forbidden"
  | "invalid-org";

/**
 * The response for a refused org, on every config route: the same
 * statuses and messages as before #345, each with its machine-readable
 * `code` (an additive field).
 */
function orgErrorResponse(error: OrgResolutionError): Response {
  switch (error) {
    case "invalid-org-param":
      return invalidOrg("Invalid org parameter");
    case "cross-org-forbidden":
      return crossOrgForbidden();
    case "invalid-org":
      return invalidOrg();
  }
}

function resolveOrg(
  request: Request,
  session: SessionData
): { crossOrg: boolean; org: string } | { error: OrgResolutionError } {
  const orgParam = new URL(request.url).searchParams.get("org");

  // Slash-named orgs are addressable: org names are free-text (stored
  // values may predate admin.ts's shape guard), and every engine-URL
  // interpolation of the resolved org is encodeURIComponent'd (the
  // handleConfig local for proxy paths, fetchResourceState internally
  // for the gate's lookups), which neutralizes "/". Rejecting the shape
  // here would re-break the dialogs' list fetches (the #247 symptom)
  // for anyone operating on such an org.
  let resolved: { crossOrg: boolean; org: string };
  if (orgParam === null) {
    resolved = { crossOrg: false, org: session.org };
  } else {
    const trimmed = orgParam.trim();
    if (!trimmed) {
      return { error: "invalid-org-param" };
    }
    if (trimmed === session.org.trim()) {
      // Trim BOTH sides: buildConfigUrl trims the param before sending,
      // so a legacy whitespace-padded stored org (" team") would never
      // equal its own trimmed echo and its admin would land in the
      // cross-org 403 — the #247 symptom again (#253 review). Resolve
      // to the RAW session.org so the engine path matches what the
      // no-param branch produces for the same caller.
      resolved = { crossOrg: false, org: session.org };
    } else if (session.isSuperAdmin !== true) {
      return { error: "cross-org-forbidden" };
    } else {
      resolved = { crossOrg: true, org: trimmed };
    }
  }

  // The one shape encoding can't neutralize: bare "." / ".." survive
  // encodeURIComponent and URL parsers normalize the dot segment into
  // traversal (/orgs/../x → /x). Validated on the RESOLVED org — the
  // no-param session default included — because a param-only check
  // misses an org literally named "." reaching engine paths through
  // session.org (#253 review P2). admin.ts rejects these at user
  // create/move, but stored values predating that guard must still be
  // stopped here.
  if (isPathShapedOrg(resolved.org)) {
    return { error: "invalid-org" };
  }

  return resolved;
}

// Read the current global MCP pool's owners (#292). The pool is one shared
// library, so the org only affects logging and the not-migrated fallback; what
// we need is each server's `ownerOrg` to decide whether a non-super-admin may
// edit a given row. Ownership is the portal's to enforce — the worker stores,
// stamps and returns `ownerOrg` but does not gate on it (worker#417).
//
// Fails closed: a thrown fetch or non-2xx propagates to the caller, which maps
// it to a 502 so an edit is denied rather than performed against an unknown
// pool. `ownerOrg` is absent when talking to a pre-2.51 worker or for a legacy
// entry; callers treat "absent" as not-yours (super-admin only).
async function fetchMcpServerOwners(
  env: Env,
  org: string
): Promise<Map<string, string | undefined>> {
  const res = await engineFetch(
    env,
    `/api/v1/admin/orgs/${encodeURIComponent(org)}/mcp-servers`
  );
  if (!res.ok) {
    // Release the unread error body before the early return.
    await discardBody(res);
    throw new Error(`MCP pool read failed (${res.status})`);
  }
  const body = (await res.json()) as {
    servers?: { id?: unknown; ownerOrg?: unknown }[];
  };
  // Fail closed on a well-formed 200 that isn't the expected shape: without a
  // real `servers` array we cannot tell an edit from an add, and defaulting to
  // "empty pool" would let an edit slip through as an add. An empty array is a
  // legitimately empty pool and is fine.
  if (!Array.isArray(body.servers)) {
    throw new Error("MCP pool read returned no servers array");
  }
  const owners = new Map<string, string | undefined>();
  for (const s of body.servers) {
    if (typeof s.id === "string") {
      owners.set(s.id, typeof s.ownerOrg === "string" ? s.ownerOrg : undefined);
    }
  }
  return owners;
}

export async function handleConfig(
  request: Request,
  env: Env,
  session: SessionData,
  pathname: string
): Promise<Response> {
  const resolved = resolveOrg(request, session);
  if ("error" in resolved) return orgErrorResponse(resolved.error);

  // /api/config/api-keys* → partner API keys (#354). Org scoping is enforced
  // in worker/api-keys.ts against this resolved org and the session.
  if (isApiKeysPath(pathname)) {
    return handleApiKeys(request, env, session, resolved, pathname);
  }

  // /api/config/modes/{name}/share-code → GET (#345). Matched before the
  // generic mode route, whose `(.+)` would capture `{name}/share-code` as
  // a mode name. A read, scoped exactly like the mode GET: any session for
  // its own org, super-admins cross-org (`resolveOrg`). The RAW resolved
  // org goes to the worker, so it reads the same key the mode GET does.
  const modeShareCodeMatch = pathname.match(SHARE_CODE_PATH);
  if (modeShareCodeMatch?.[1]) {
    if (request.method !== "GET") {
      return shareCodeError(
        "Method not allowed",
        SHARE_CODE_ERRORS.methodNotAllowed,
        405
      );
    }
    const modeName = safeDecode(modeShareCodeMatch[1]);
    if (modeName === null) {
      return shareCodeInvalidModeName();
    }
    return handleModeShareCode(env, resolved.org, modeName, {
      caller: { isSuperAdmin: session.isSuperAdmin === true },
      signal: request.signal,
    });
  }

  // Named so the raw-vs-encoded distinction travels with the variable:
  // the round-3 double-encoding bug happened because a pre-encoded local
  // called `org` was passed where raw resolved.org was expected. Helpers
  // that take an org (fetchResourceState, preflightMode,
  // gateConfigMutation, the rights migration) take RAW resolved.org;
  // path templates below take this.
  const encodedOrg = encodeURIComponent(resolved.org);

  // /api/config/prompt-overrides → GET (any session) / PUT/DELETE (admin)
  if (pathname === "/api/config/prompt-overrides") {
    if (isAdminMutation(request.method, session)) {
      return errorResponse("Forbidden", 403);
    }
    return proxyToEngine(
      request,
      env,
      `/api/v1/admin/orgs/${encodedOrg}/prompt-overrides`,
      ["GET", "PUT", "DELETE"]
    );
  }

  // /api/config/modes/{name}/_rename → POST. Matched BEFORE the generic
  // mode route below — the `(.+)` there would otherwise capture
  // `{name}/_rename` as the mode name and reject POST as 405. The engine
  // (#232) reslugs the mode in place and keeps the old slug as an alias
  // so existing END-USER assignments aren't stranded.
  //
  // Authorization (#240): admins and cross-org super-admins pass as
  // before; non-admin shepherds pass with EDIT rights on the source
  // mode. `rightsFor` returns `[]` for modes when the verb field is
  // unset, so the pre-#181 admin-only baseline (both mode fields
  // undefined → deny) holds without a separate check. Publish-only
  // shepherds are denied — rename changes the mode's identity, which is
  // an edit-side action.
  //
  // Rights migration (#240): per-user `mode_edit_rights` /
  // `mode_publish_rights` are slug-scoped and nothing in the authz path
  // reads aliases, so renaming would strand every shepherd holding the
  // old slug. Around the engine call we run an expand→contract
  // migration over the target org's users (see worker/rights-migration
  // .ts for the atomicity model — at every intermediate point a user's
  // rights cover whichever slug is live).
  //
  // `[^/]+` (not `.+`) so `.../foo/_rename/_rename` doesn't slip past
  // with modeName = "foo/_rename" and waste an engine round-trip on a
  // guaranteed 404. Mode names are always single URL segments — the
  // portal URL-encodes any slashes upstream.
  const modeRenameMatch = pathname.match(
    /^\/api\/config\/modes\/([^/]+)\/_rename$/
  );
  if (modeRenameMatch?.[1]) {
    const modeName = safeDecode(modeRenameMatch[1]);
    if (modeName === null) return invalidModeNameResponse();
    if (
      !resolved.crossOrg &&
      !hasAdminPowers(session) &&
      !hasRights(rightsFor(session, "mode", "edit"), modeName)
    ) {
      return errorResponse("Forbidden", 403);
    }
    // Method check before the body read so a non-POST still gets 405
    // (proxyToEngine would normally handle this, but we consume the
    // body first and a failed json() on a bodyless GET would misreport
    // as 400).
    if (request.method !== "POST") {
      return errorResponse("Method not allowed", 405);
    }
    // The migration needs `newName` before the engine call, so the arm
    // reads the body (one-shot stream) and passes the parsed copy back
    // through proxyToEngine. `| null` in the cast: the JSON literal
    // `null` parses without throwing, and dereferencing it would 500
    // instead of the 400 every other malformed body gets.
    let renameBody: { newName?: unknown } | null;
    try {
      renameBody = (await request.json()) as { newName?: unknown } | null;
    } catch {
      return errorResponse("Invalid JSON", 400);
    }
    const newName =
      typeof renameBody?.newName === "string" ? renameBody.newName.trim() : "";
    if (!newName) {
      return errorResponse("Missing newName", 400);
    }

    // Preflights — both fail CLOSED (engine error or a payload missing
    // its canonical name → 502 retry, before any rights mutation), and
    // both engine GETs run in parallel (independent lookups; rd-4
    // latency note) with results evaluated source-first so the response
    // precedence is unchanged.
    //
    // Preflight 1 — the addressed slug must be the mode's CANONICAL
    // name. The engine resolves the rename source through aliases
    // (findModeBySlug honors aliases, engine #284), while this arm's
    // authz + migration key on the addressed slug. Without this check a
    // shepherd holding rights only on a stale ALIAS (e.g. left behind
    // by a retire-and-forward) could rename — and thereby capture — the
    // aliased-to mode, stranding its real shepherds. Runs AFTER authz,
    // so a no-rights caller can't probe mode existence through it.
    //
    // Preflight 2 — collision check BEFORE expanding rights. Without
    // it, renaming TO an existing mode's slug would grant every
    // old-slug holder rights on that live mode for the window between
    // expand and the engine's 409 (and permanently, if compensation's
    // best-effort write fails). The engine GET resolves aliases, so a
    // newName matching another mode's name OR alias surfaces here; a
    // newName that is THIS mode's own alias returns the same mode and
    // falls through — that's the engine's valid promote-own-alias
    // un-rename.
    // Raw resolved.org — fetchResourceState encodes internally; passing
    // the pre-encoded `org` local would double-encode (#253 review).
    const [source, target] = await Promise.all([
      preflightMode(env, resolved.org, modeName),
      preflightMode(env, resolved.org, newName),
    ]);
    // Source-first evaluation, FULLY: the source's definitive answers
    // (missing → 404, alias-addressed → 409) take precedence over a
    // target-side engine error — a flaky target GET must not mask
    // "the mode you're renaming doesn't exist" behind a generic
    // 502 retry prompt the user can never satisfy (rd-5 review).
    if (source.status === "error") {
      return errorResponse(
        "Engine unreachable; rename not attempted. Retry the rename.",
        502
      );
    }
    if (source.status === "missing") {
      return errorResponse("Mode not found", 404);
    }
    const canonicalName = source.mode.name;
    if (canonicalName !== modeName) {
      return errorResponse(
        `"${modeName}" is an alias of "${canonicalName}" — rename the mode via its canonical slug`,
        409
      );
    }
    if (target.status === "error") {
      return errorResponse(
        "Engine unreachable; rename not attempted. Retry the rename.",
        502
      );
    }
    if (target.status === "found" && target.mode.name !== canonicalName) {
      return errorResponse(
        `Slug "${newName}" already belongs to another mode (as a name or alias) in this org`,
        409
      );
    }

    // Phase 1 — expand: affected users hold BOTH slugs. Aborts (500)
    // without calling the engine if the user store can't be fully
    // updated, so a half-migrated store never coexists with a rename.
    //
    // `resolved.org` (raw), NOT the URL-encoded `org` used for engine
    // paths: stored `user.org` values are raw strings, so an org slug
    // that encodes differently (space, non-ASCII) would otherwise match
    // nobody and silently strand every shepherd (Frank rd-1 P1).
    let migrationRecords: MigrationRecord[];
    try {
      migrationRecords = await expandOrgModeRights(
        env,
        resolved.org,
        modeName,
        newName
      );
    } catch {
      return errorResponse("Rights migration failed; rename aborted", 500);
    }

    // Engine call under try/catch: a thrown fetch (network blip, DNS)
    // is an AMBIGUOUS outcome — the rename may or may not have applied.
    // Keep the superset (both slugs) rather than guessing: compensating
    // a rename that actually landed would strand every shepherd, while
    // a stale extra entry is inert. 502 tells the caller to retry.
    let engineRes: Response;
    try {
      engineRes = await proxyToEngine(
        request,
        env,
        `/api/v1/admin/orgs/${encodedOrg}/modes/${encodeURIComponent(modeName)}/_rename`,
        ["POST"],
        // Forward the TRIMMED newName — the same value the migration
        // used (Frank rd-1 P2).
        { ...renameBody, newName }
      );
    } catch (err) {
      console.error(
        `rename ${modeName}→${newName} (org=${resolved.org}): engine call threw after expand; leaving rights superset in place`,
        err
      );
      return errorResponse(
        "Engine unreachable; rename may not have applied. Retry the rename.",
        502
      );
    }

    // Phase 3 — classify the outcome:
    //   2xx        → rename applied → contract (drop the old slug).
    //   400–499    → engine definitively rejected (validation, races on
    //                collision/404) → compensate (drop the never-live
    //                new slug).
    //   everything → AMBIGUOUS. A 5xx can be emitted by a gateway after
    //   else         the engine committed — or WHILE the engine is
    //                still processing, so even a probe that reports the
    //                old name doesn't prove the rename won't land
    //                moments later (rd-3 review). The probe is used
    //                only in the ONE direction it's definitive: seeing
    //                the NEW canonical name proves the rename applied →
    //                contract. Every other 5xx-class outcome keeps the
    //                superset (both slugs) + logs — never compensate on
    //                uncertainty. Worst case is an inert extra entry;
    //                compensating a rename that lands strands every
    //                shepherd. (3xx lands here too rather than in the
    //                "rejected" band — it's not evidence of failure.)
    // Cleanup is best-effort in all branches (affected users already
    // hold the live slug; failures log inside the helper), and the
    // engine's response passes through regardless.
    if (engineRes.ok) {
      await contractOrgModeRights(env, migrationRecords, modeName, newName);
    } else if (engineRes.status >= 400 && engineRes.status < 500) {
      await contractOrgModeRights(env, migrationRecords, newName, modeName);
    } else {
      const probe = await preflightMode(env, resolved.org, modeName);
      if (probe.status === "found" && probe.mode.name === newName) {
        await contractOrgModeRights(env, migrationRecords, modeName, newName);
      } else {
        console.error(
          `rename ${modeName}→${newName} (org=${resolved.org}): engine returned ${engineRes.status} and the probe could not confirm the rename applied; leaving rights superset in place`
        );
      }
    }
    return engineRes;
  }

  // /api/config/modes/{name}/_clone → POST. Opened to shepherds (#257):
  // rename-parity gate — admins and cross-org super-admins pass as
  // before; non-admin shepherds pass with EDIT rights on the source
  // slug (publish-only stays denied; cloning is an edit-side action).
  // The engine creates a new mode with the new slug + optional label;
  // content is copied verbatim from the source.
  //
  // Cloner auto-grant (#257): mode_edit_rights / mode_publish_rights
  // are slug-scoped and no shepherd holds rights on the fresh slug, so
  // a non-admin clone would otherwise land on a mode its own creator
  // can't edit. Non-admin same-org cloners are granted, on the new
  // slug, exactly the verbs they hold on the SOURCE (edit always — the
  // gate requires it; publish only if they hold it there), BEFORE the
  // engine call (#240 expand-first model). Compensation runs only on a
  // definitive engine 4xx — ambiguity keeps the superset. Admin/cross-
  // org callers need no grant (mode admin trump). Shepherd clones that
  // succeed are signalled via X-Bootstrap-Grant — keyed on the OUTCOME
  // (shepherd + engine 2xx), not on whether this request's grant wrote
  // anything, so a retry after an ambiguous first attempt (grant
  // already in KV) still tells the client to mirror (#258 rd-1).
  //
  // Collision preflight (#258 rd-1 P1, same threat as the rename arm's
  // preflight 2): the grant MUST NOT run until the engine confirms
  // `newName` is unused — the engine GET resolves canonical names AND
  // aliases, so a found result 409s before any rights mutation.
  // Without this, a shepherd could "clone onto" a live mode's slug and
  // hold real KV rights on it for the grant→409→compensate window —
  // permanently, if compensation's best-effort write failed. The
  // preflight fails CLOSED (engine error → 502, nothing mutated); the
  // engine's own 409 remains the backstop for the TOCTOU race between
  // preflight and create, with compensation covering that path.
  //
  // No canonical-slug preflight on the SOURCE, deliberately: the
  // engine resolves an alias-addressed source, but clone neither
  // mutates the source nor keys any rights on it — the grant attaches
  // to the FRESH slug, and mode content is already readable by any
  // session via the ungated GET — so alias addressing isn't capturable
  // here (contrast _rename and _retire). Matched above the catch-all
  // for the same regex-ordering reason as _rename; `[^/]+` likewise.
  const modeCloneMatch = pathname.match(
    /^\/api\/config\/modes\/([^/]+)\/_clone$/
  );
  if (modeCloneMatch?.[1]) {
    const modeName = safeDecode(modeCloneMatch[1]);
    if (modeName === null) return invalidModeNameResponse();
    if (
      !resolved.crossOrg &&
      !hasAdminPowers(session) &&
      !hasRights(rightsFor(session, "mode", "edit"), modeName)
    ) {
      return errorResponse("Forbidden", 403);
    }
    // Method check before the body read — see the _rename arm.
    if (request.method !== "POST") {
      return errorResponse("Method not allowed", 405);
    }
    // The grant needs `newName` before the engine call, so this arm
    // consumes the body (one-shot stream) and passes the parsed copy
    // through proxyToEngine, mirroring _rename.
    let cloneBody: { newName?: unknown } | null;
    try {
      cloneBody = (await request.json()) as { newName?: unknown } | null;
    } catch {
      return errorResponse("Invalid JSON", 400);
    }
    const newName =
      typeof cloneBody?.newName === "string" ? cloneBody.newName.trim() : "";
    if (!newName) {
      return errorResponse("Missing newName", 400);
    }

    const isShepherdClone = !resolved.crossOrg && !hasAdminPowers(session);
    // Whether the cloner holds PUBLISH on the source — drives both the
    // grant shape and the response header's verb list.
    const sourcePublishHeld =
      isShepherdClone &&
      hasRights(rightsFor(session, "mode", "publish"), modeName);
    let grantedFields: RightsField[] = [];
    if (isShepherdClone) {
      // P1 preflight — see the arm comment. Runs only on the shepherd
      // path; admin clones keep the preflight-free fast path (no grant
      // to protect, and the engine's 409 already handles collisions).
      const collision = await preflightMode(env, resolved.org, newName);
      if (collision.status === "error") {
        return errorResponse(
          "Engine unreachable; clone not attempted. Retry the clone.",
          502
        );
      }
      if (collision.status === "found") {
        const conflict = errorResponse(
          `A mode named "${newName}" already exists (as a mode or alias)`,
          409
        );
        // Ambiguous-commit reconciliation (#258 rd-2 P2): if a prior
        // attempt's engine create COMMITTED but its response was lost,
        // the grant was kept (ambiguity never contracts) and the retry
        // lands here — without a signal, the session could never learn
        // the rights it already holds and the interrupted clone stays
        // invisible until re-login. The live session is re-hydrated
        // from KV per request, so it already carries any kept grant:
        // surface the caller's ACTUAL verbs on the colliding slug on
        // the 409. This never invents rights — it names exactly what
        // the session holds; a caller with no rights on the slug gets
        // the bare 409.
        if (hasRights(rightsFor(session, "mode", "edit"), newName)) {
          const verbs = ["edit"];
          if (hasRights(rightsFor(session, "mode", "publish"), newName)) {
            verbs.push("publish");
          }
          const flagged = new Response(conflict.body, conflict);
          flagged.headers.set("X-Bootstrap-Grant", verbs.join(","));
          return flagged;
        }
        return conflict;
      }
      // Grant exactly the verbs held on the SOURCE slug (edit is
      // guaranteed by the gate above; publish only if held there).
      const grantFields: RightsField[] = sourcePublishHeld
        ? ["mode_edit_rights", "mode_publish_rights"]
        : ["mode_edit_rights"];
      try {
        grantedFields = await grantModeSlugToUser(
          env,
          session.email,
          newName,
          grantFields
        );
      } catch (err) {
        console.error(
          `clone: rights grant failed for ${session.email} ("${newName}")`,
          err
        );
        return errorResponse("Failed to grant cloner rights", 502);
      }
    }
    // Wrapped so a thrown engine fetch after the grant surfaces as the
    // 502-retry contract instead of an unhandled 500 (#258 rd-1); the
    // grant is kept — ambiguity never contracts rights.
    let engineRes: Response;
    try {
      engineRes = await proxyToEngine(
        request,
        env,
        `/api/v1/admin/orgs/${encodedOrg}/modes/${encodeURIComponent(modeName)}/_clone`,
        ["POST"],
        // Forward the TRIMMED newName — the same value the grant used
        // (rename-arm Frank rd-1 P2 parity; #258 rd-1).
        { ...cloneBody, newName }
      );
    } catch (err) {
      console.error(
        `clone: engine call failed after grant for ${session.email} ("${newName}")`,
        err
      );
      return errorResponse(
        "Engine unreachable; the clone may not have been created. Retry the clone.",
        502
      );
    }
    if (
      grantedFields.length > 0 &&
      engineRes.status >= 400 &&
      engineRes.status < 500
    ) {
      await revokeModeSlugFromUser(env, session.email, newName, grantedFields);
    }
    // Keyed on the OUTCOME (shepherd + engine 2xx), not on whether THIS
    // request's grant wrote anything — a retry after an ambiguous first
    // attempt finds the grant already in KV (grantedFields []) and must
    // still tell the client to mirror (#258 rd-1). The value names the
    // verbs the caller now holds on the new slug: the ones this grant
    // ensured, plus publish if the pre-grant session already carried it
    // there — precise, so the client mirrors truth instead of
    // recomputing it (#258 rd-2).
    if (isShepherdClone && engineRes.ok) {
      const verbs = ["edit"];
      if (
        sourcePublishHeld ||
        hasRights(rightsFor(session, "mode", "publish"), newName)
      ) {
        verbs.push("publish");
      }
      const flagged = new Response(engineRes.body, engineRes);
      flagged.headers.set("X-Bootstrap-Grant", verbs.join(","));
      return flagged;
    }
    return engineRes;
  }

  // /api/config/modes/{name}/_retire → POST. Retires the source mode
  // by moving its canonical slug (+ its own existing aliases) onto the
  // target mode's aliases array, then deleting the source. Users
  // assigned to the source slug (or any of its previous aliases)
  // silently resolve to the target — the "bring FIA Coach users over
  // silently" flow from Ian's #232 plan §3.
  //
  // Opened to shepherds (#257) at DELETE-parity-plus: admins and
  // cross-org super-admins pass as before; a non-admin shepherd needs
  // EDIT + PUBLISH on the source (retire is strictly more destructive
  // than DELETE, which already demands both) AND EDIT on the CANONICAL
  // forward target (retire widens the target's alias array — an edit
  // of the target).
  //
  // Two fail-closed preflights for the shepherd path, mirroring the
  // #240 rename arm: (1) the addressed source slug must be the mode's
  // canonical name — the engine resolves aliases, so without this a
  // shepherd holding rights only on a STALE ALIAS could retire the
  // aliased-to mode out from under its real shepherds; (2) `forwardTo`
  // resolves to its canonical name and the shepherd's edit rights are
  // checked against THAT, so an alias can't launder the target rights
  // check. Both run AFTER the coarse source-rights gate, so a
  // no-rights caller can't probe mode existence through them.
  //
  // Non-goal (v1, documented in #257): rights inheritance. Shepherds
  // of the retired mode do NOT gain rights on the forward target;
  // their entries for the retired slug go inert, exactly as with a
  // DELETE today. `[^/]+` for the same reason as _rename and _clone.
  const modeRetireMatch = pathname.match(
    /^\/api\/config\/modes\/([^/]+)\/_retire$/
  );
  if (modeRetireMatch?.[1]) {
    const modeName = safeDecode(modeRetireMatch[1]);
    if (modeName === null) return invalidModeNameResponse();
    const isShepherdRetire = !resolved.crossOrg && !hasAdminPowers(session);
    if (
      isShepherdRetire &&
      (!hasRights(rightsFor(session, "mode", "edit"), modeName) ||
        !hasRights(rightsFor(session, "mode", "publish"), modeName))
    ) {
      return errorResponse("Forbidden", 403);
    }
    // Method check before the body read — see the _rename arm.
    if (request.method !== "POST") {
      return errorResponse("Method not allowed", 405);
    }
    let retireBody: { forwardTo?: unknown } | null;
    try {
      retireBody = (await request.json()) as { forwardTo?: unknown } | null;
    } catch {
      return errorResponse("Invalid JSON", 400);
    }
    const forwardTo =
      typeof retireBody?.forwardTo === "string"
        ? retireBody.forwardTo.trim()
        : "";
    if (!forwardTo) {
      return errorResponse("Missing forwardTo", 400);
    }

    if (isShepherdRetire) {
      // Both engine GETs run in parallel (independent lookups),
      // evaluated source-first so a flaky target GET can't mask a
      // definitive source answer (rd-5 rename review, same rule).
      const [source, target] = await Promise.all([
        preflightMode(env, resolved.org, modeName),
        preflightMode(env, resolved.org, forwardTo),
      ]);
      if (source.status === "error") {
        return errorResponse(
          "Engine unreachable; retire not attempted. Retry the retire.",
          502
        );
      }
      if (source.status === "missing") {
        return errorResponse("Mode not found", 404);
      }
      if (source.mode.name !== modeName) {
        return errorResponse(
          `"${modeName}" is an alias of "${source.mode.name}" — retire the mode via its canonical slug`,
          409
        );
      }
      if (target.status === "error") {
        return errorResponse(
          "Engine unreachable; retire not attempted. Retry the retire.",
          502
        );
      }
      if (target.status === "missing") {
        return errorResponse("Forward target not found", 404);
      }
      if (!hasRights(rightsFor(session, "mode", "edit"), target.mode.name)) {
        return errorResponse("Forbidden", 403);
      }
    }

    return proxyToEngine(
      request,
      env,
      `/api/v1/admin/orgs/${encodedOrg}/modes/${encodeURIComponent(modeName)}/_retire`,
      ["POST"],
      // Forward the TRIMMED forwardTo — the value the preflights
      // authorized (#258 rd-1; rename-arm parity).
      { forwardTo }
    );
  }

  // /api/config/modes/{name} → GET (any session) / PUT/DELETE (per-mode
  // verb-perms, admin-trump)
  const modeMatch = pathname.match(/^\/api\/config\/modes\/(.+)$/);
  if (modeMatch?.[1]) {
    const modeName = safeDecode(modeMatch[1]);
    if (modeName === null) return invalidModeNameResponse();
    if (request.method === "PUT" || request.method === "DELETE") {
      const gate = await gateConfigMutation(
        request,
        env,
        session,
        resolved.org,
        "mode",
        modeName,
        resolved.crossOrg
      );
      if ("error" in gate) return gate.error;
      return proxyToEngine(
        request,
        env,
        `/api/v1/admin/orgs/${encodedOrg}/modes/${encodeURIComponent(modeName)}`,
        ["GET", "PUT", "DELETE"],
        gate.parsedBody
      );
    }
    return proxyToEngine(
      request,
      env,
      `/api/v1/admin/orgs/${encodedOrg}/modes/${encodeURIComponent(modeName)}`,
      ["GET", "PUT", "DELETE"]
    );
  }

  // /api/config/languages-default → GET (any session) / PUT (admin-only)
  //
  // Org default language, rung 3 of the language cascade (#286, contract
  // on worker#236). The upstream pair is `languages-default`, NOT
  // `languages/default`: `default` is a legal language slug, so the nested
  // form would be ambiguous with a real language named "default". The
  // literal match here is likewise unambiguous — the `/languages/(.+)`
  // route below needs a slash and never sees this path — but the arm sits
  // beside the languages routes so the pair reads as one surface.
  //
  // Authorization: PUT is ADMIN-ONLY (`isAdminMutation` — the same gate
  // org-wide prompt-overrides use), deliberately stricter than the
  // per-language DELETE rule (edit + publish on the row). No verb right
  // governs it, because no verb right is org-wide: the default is one
  // pointer shared by every end user in the org, so a shepherd holding
  // edit+publish on "hindi" would otherwise be able to redirect the whole
  // org's tuning to their own language — or away from another shepherd's —
  // without holding a single right on the language they demoted. Rights
  // scope non-admin shepherds to rows; org policy stays with admins
  // (#249's trump already gives admins every row). Super admins pass via
  // hasAdminPowers even if self-demoted, and cross-org targeting is
  // already super-admin-only with an EXACT org compare in `resolveOrg`
  // (#247).
  //
  // GET stays open to any session, matching the languages list/read
  // convention: shepherds need to see which language is the org default to
  // understand whether their draft is the one end users receive.
  //
  // Body validation (`name` must reference an existing entry) is upstream's
  // job; this proxy stays thin and passes 400/409 through untouched, as it
  // does for every other config route.
  if (pathname === "/api/config/languages-default") {
    if (isAdminMutation(request.method, session)) {
      return errorResponse("Forbidden", 403);
    }
    return proxyToEngine(
      request,
      env,
      `/api/v1/admin/orgs/${encodedOrg}/languages-default`,
      ["GET", "PUT"]
    );
  }

  // /api/config/languages/{name} → GET / PUT / DELETE
  // (per-language verb-perms, admin-trump, super-admin cross-org bypass)
  const languageMatch = pathname.match(/^\/api\/config\/languages\/(.+)$/);
  if (languageMatch?.[1]) {
    const languageName = safeDecode(languageMatch[1]);
    if (languageName === null) {
      return errorResponse("Invalid language name", 400);
    }
    if (request.method === "PUT" || request.method === "DELETE") {
      const gate = await gateConfigMutation(
        request,
        env,
        session,
        resolved.org,
        "language",
        languageName,
        resolved.crossOrg
      );
      if ("error" in gate) return gate.error;
      return proxyToEngine(
        request,
        env,
        `/api/v1/admin/orgs/${encodedOrg}/languages/${encodeURIComponent(languageName)}`,
        ["GET", "PUT", "DELETE"],
        gate.parsedBody
      );
    }
    return proxyToEngine(
      request,
      env,
      `/api/v1/admin/orgs/${encodedOrg}/languages/${encodeURIComponent(languageName)}`,
      ["GET", "PUT", "DELETE"]
    );
  }

  // /api/config/user-mode/{userId} → PUT/DELETE (UUID v4 only)
  const userModeMatch = pathname.match(/^\/api\/config\/user-mode\/(.+)$/);
  if (userModeMatch?.[1]) {
    const userId = safeDecode(userModeMatch[1]);
    if (userId === null || !UUID_V4_RE.test(userId)) {
      return errorResponse("Invalid user ID", 400);
    }
    return proxyToEngine(
      request,
      env,
      `/api/v1/admin/orgs/${encodedOrg}/users/${encodeURIComponent(userId)}/mode`,
      ["PUT", "DELETE"]
    );
  }

  // /api/config/user-memory/{userId} → GET/DELETE (UUID v4 only)
  const userMemoryMatch = pathname.match(/^\/api\/config\/user-memory\/(.+)$/);
  if (userMemoryMatch?.[1]) {
    const userId = safeDecode(userMemoryMatch[1]);
    if (userId === null || !UUID_V4_RE.test(userId)) {
      return errorResponse("Invalid user ID", 400);
    }
    return proxyToEngine(
      request,
      env,
      `/api/v1/admin/orgs/${encodedOrg}/users/${encodeURIComponent(userId)}/memory`,
      ["GET", "DELETE"]
    );
  }

  // /api/config/modes → GET
  if (pathname === "/api/config/modes") {
    return proxyToEngine(
      request,
      env,
      `/api/v1/admin/orgs/${encodedOrg}/modes`,
      ["GET"]
    );
  }

  // /api/config/languages → GET
  if (pathname === "/api/config/languages") {
    return proxyToEngine(
      request,
      env,
      `/api/v1/admin/orgs/${encodedOrg}/languages`,
      ["GET"]
    );
  }

  // /api/config/language-scaffold → GET (org-scope; worker returns
  // a bundled default if no override is stored). PUT/DELETE are not
  // wired yet — there's no UI for editing the template, and exposing
  // mutation paths without admin gating would be unsafe.
  if (pathname === "/api/config/language-scaffold") {
    return proxyToEngine(
      request,
      env,
      `/api/v1/admin/orgs/${encodedOrg}/language-scaffold`,
      ["GET"]
    );
  }

  // /api/config/resources?language=xx → GET (#230). Read-only aggregation
  // across the org's MCP servers; any session may read, matching the
  // modes/languages GET convention. `language` is required — the upstream
  // aggregation is language-scoped by contract (worker#257), and proxying
  // without it would burn an engine round-trip on a guaranteed 4xx.
  if (pathname === "/api/config/resources") {
    const language =
      new URL(request.url).searchParams.get("language")?.trim() ?? "";
    if (!language) {
      return errorResponse("Missing required query param: language", 400);
    }
    return proxyToEngine(
      request,
      env,
      `/api/v1/admin/orgs/${encodedOrg}/resources?language=${encodeURIComponent(language)}`,
      ["GET"]
    );
  }

  // /api/config/mcp-servers → the shared global MCP server pool (#292).
  // GET: any admin. POST (add/edit): admins, but editing an existing server
  // requires owning it (super-admins edit anything). This worker is the only
  // enforcement point — the engine takes one shared admin token and has no
  // per-user identity — so the ownership check lives here, not in the client.
  if (pathname === "/api/config/mcp-servers") {
    if (!hasAdminPowers(session)) {
      return errorResponse("Forbidden", 403);
    }
    const enginePath = `/api/v1/admin/orgs/${encodedOrg}/mcp-servers`;

    if (request.method === "GET") {
      return proxyToEngine(request, env, enginePath, ["GET"]);
    }

    if (request.method === "POST") {
      // Read the write body once to learn the target id, then hand the parsed
      // copy to proxyToEngine (request bodies are one-shot streams).
      let body: { id?: unknown };
      try {
        body = (await request.json()) as { id?: unknown };
      } catch {
        return errorResponse("Invalid JSON", 400);
      }
      // A JSON literal `null` (or any non-object) parses without throwing;
      // guard before dereferencing so it's a 400, not a 500.
      if (body === null || typeof body !== "object") {
        return errorResponse(
          "Request body must be a server config object",
          400
        );
      }
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) {
        return errorResponse("Server config must include a string id", 400);
      }
      // Forward the trimmed id so the key whose ownership we verify below is the
      // exact key the engine upserts — otherwise `{id: "helps "}` would be
      // checked as "helps" but written under "helps ".
      body.id = id;

      // Adding a new server is open to any admin; editing an existing one is
      // owner-scoped. Super-admins skip the check (they manage everything), so
      // only a non-super caller pays the extra pool read.
      if (session.isSuperAdmin !== true) {
        let owners: Map<string, string | undefined>;
        try {
          owners = await fetchMcpServerOwners(env, resolved.org);
        } catch {
          return errorResponse(
            "Couldn't verify server ownership — try again.",
            502
          );
        }
        if (owners.has(id)) {
          const ownerOrg = owners.get(id);
          // Absent ownerOrg is treated as not-yours: only super-admins manage
          // un-attributed rows. Worker >= 2.51 always returns a concrete
          // ownerOrg (its projection defaults an absent stored value to the
          // migrated unfoldingWord pool — no data back-fill needed), so this
          // fallback only applies when talking to an older worker.
          if (ownerOrg === undefined || ownerOrg !== resolved.org) {
            return errorResponse(
              "You can only edit MCP servers your org owns.",
              403
            );
          }
        }
        // This owner check and the upsert below are not atomic: the shared
        // pool has no compare-and-swap (worker#386 / admin-portal#278), so a
        // row created by another org in the read-write window could be
        // overwritten by an add that read it as absent. That last-write-wins
        // window is the accepted property of the pool design (admins are
        // trusted operators, per #278); closing it needs a CAS in the worker,
        // which is deliberately out of scope here.
      }
      return proxyToEngine(request, env, enginePath, ["POST"], body);
    }

    return errorResponse("Method not allowed", 405);
  }

  // /api/config/mcp-servers/{id} → DELETE only. Deletions go through uW: a
  // partner's server may be referenced by another org's modes and nothing
  // tracks those cross-org references today, so partners never delete (Elsy,
  // #292). Modelled as super-admin-only — the portal's cross-org authority.
  const mcpDeleteMatch = pathname.match(
    /^\/api\/config\/mcp-servers\/([^/]+)$/
  );
  if (mcpDeleteMatch?.[1]) {
    // Method before role: a non-DELETE on this DELETE-only path is a 405
    // regardless of who asks, rather than a misleading 403.
    if (request.method !== "DELETE") {
      return errorResponse("Method not allowed", 405);
    }
    if (session.isSuperAdmin !== true) {
      return errorResponse("Deleting MCP servers requires a super admin", 403);
    }
    const serverId = safeDecode(mcpDeleteMatch[1]);
    if (serverId === null) {
      return errorResponse("Invalid server id encoding", 400);
    }
    return proxyToEngine(
      request,
      env,
      `/api/v1/admin/orgs/${encodedOrg}/mcp-servers/${encodeURIComponent(serverId)}`,
      ["DELETE"]
    );
  }

  const registryResponse = await handleLanguageRegistry(
    request,
    env,
    session,
    pathname
  );
  if (registryResponse) return registryResponse;

  return errorResponse("Not found", 404);
}

// ---------------------------------------------------------------------------
// Global language registry (worker#487)
// ---------------------------------------------------------------------------

// A registry key: an ISO 639-3 code ("arb"), optionally with the DCV variant
// ("ind-dcv"). The worker validates the code against its ISO list; this shape
// check only keeps junk out of the upstream path.
const REGISTRY_KEY_RE = /^[a-z]{3}(?:-dcv)?$/;

// Org-less routes: the registry is one table shared by every org, like the
// MCP server pool. Returns null when the path is not one of them.
//
// - GET /api/config/language-codes: the ISO list behind the code picker.
//   Any session, like the languages list.
// - GET /api/config/language-registry: who holds each code, so the language
//   page can say "Owned by …" before anyone clicks Publish. Any session; the
//   409 a publish gets already names the owning org (#487 decision 6).
//   `?check=true` adds a scan of every org's languages, so it is super-admin
//   only.
// - POST /api/config/language-registry/{key}/transfer: moves a code to
//   another org's language. Super-admin only. The worker cannot tell an org
//   admin from a super admin (every portal call carries the one admin key),
//   so this check is the role boundary, as for MCP delete.
async function handleLanguageRegistry(
  request: Request,
  env: Env,
  session: SessionData,
  pathname: string
): Promise<Response | null> {
  if (pathname === "/api/config/language-codes") {
    return proxyToEngine(request, env, "/api/v1/admin/language-codes", ["GET"]);
  }

  if (pathname === "/api/config/language-registry") {
    const check = new URL(request.url).searchParams.get("check") === "true";
    if (check && session.isSuperAdmin !== true) {
      return errorResponse(
        "The registry check report requires a super admin",
        403
      );
    }
    return proxyToEngine(
      request,
      env,
      `/api/v1/admin/language-registry${check ? "?check=true" : ""}`,
      ["GET"]
    );
  }

  const transferMatch = pathname.match(
    /^\/api\/config\/language-registry\/([^/]+)\/transfer$/
  );
  if (transferMatch?.[1]) {
    // Method before role, as for MCP delete: a wrong verb is a 405 for anyone.
    if (request.method !== "POST") {
      return errorResponse("Method not allowed", 405);
    }
    if (session.isSuperAdmin !== true) {
      return errorResponse(
        "Transferring a language code requires a super admin",
        403
      );
    }
    const key = safeDecode(transferMatch[1]);
    if (key === null || !REGISTRY_KEY_RE.test(key)) {
      return errorResponse("Invalid language code", 400);
    }
    return proxyToEngine(
      request,
      env,
      `/api/v1/admin/language-registry/${encodeURIComponent(key)}/transfer`,
      ["POST"]
    );
  }

  return null;
}

// Exported for unit tests in tests/config-authz.test.ts (verb-perms
// helpers) and tests/admin-api-key.test.ts (fetchResourceState,
// fetchMcpServerOwners). Internal use of these helpers stays inside this
// module; no other production caller should reach into them.
export const __testInternals = {
  computeRequiredVerbsForPut,
  fetchMcpServerOwners,
  fetchResourceState,
  hasRights,
  rightsFor,
};
