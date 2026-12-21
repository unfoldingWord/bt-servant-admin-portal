import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { faSpinnerThird } from "@fortawesome/pro-light-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { Save } from "lucide-react";
import { useMutationState, useQueryClient } from "@tanstack/react-query";
import { useBlocker } from "react-router";

import { useAuthStore } from "@/lib/auth-store";
import { wouldBlankStoredDocument } from "@/lib/autosave-gate";
import {
  contextSwitchReason,
  decideContextChange,
} from "@/lib/context-org-guard";
import { computeLanguageDefaultState } from "@/lib/language-default-state";
import {
  isDefaultBlockedDeleteError,
  selectLanguageMutationBanner,
} from "@/lib/language-error-surface";
import {
  TransferBlockedError,
  publishedOnTransferSettle,
  transferBlockedReason,
} from "@/lib/language-identity";
import {
  LanguageCodeConflictError,
  LanguageForbiddenError,
} from "@/lib/languages-api";
import {
  classifyMutationSettle,
  reconcileReanchor,
  stillOwnsSelection,
  type SavedRow,
  type SelectionTarget,
} from "@/lib/mutation-ownership";
import {
  effectiveLanguageEditRights,
  effectiveLanguagePublishRights,
  hasAdminPowers,
  hasAnyLanguageAccess,
  hasAnyRights,
  hasRights,
} from "@/lib/permissions";
import { useUiStore } from "@/lib/ui-store";
import { useDebounced } from "@/hooks/use-debounced";
import {
  TRANSFER_MUTATION_KEY,
  isTransferOf,
  languageQueryKeys,
  useDeleteLanguage,
  useLanguage,
  useLanguages,
  useOrgDefaultLanguage,
  useSaveLanguage,
  useSetOrgDefaultLanguage,
  useTransferLanguageCode,
} from "@/hooks/use-languages";
import { useLanguageScaffold } from "@/hooks/use-language-scaffold";
import type { Language } from "@/types/language";
import type { MarkdownHeading } from "@/types/markdown";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  LanguageCodeBar,
  type LanguageIdentityChange,
} from "@/components/language-code-bar";
import { LanguageSelector } from "@/components/language-selector";
import {
  MarkdownEditor,
  type MarkdownEditorHandle,
} from "@/components/markdown-editor";
import { MarkdownToc } from "@/components/markdown-toc";
import { OrgContextSelector } from "@/components/org-context-selector";
import { PageHeader } from "@/components/page-header";

const AUTO_SAVE_DEBOUNCE_MS = 800;

// The live (org, language) selection, read from the store at the moment a
// mutation settles. Module-scope so it needs no dependency threading, and
// reads `getState()` (not the render-time closure) so it reflects any
// discard-and-switch or org switch that happened during the in-flight write.
function liveSelectionTarget(): SelectionTarget {
  const s = useUiStore.getState();
  return { org: s.contextOrg, language: s.selectedLanguage };
}

export function LanguagesPage() {
  const user = useAuthStore((s) => s.user);
  const selectedLanguage = useUiStore((s) => s.selectedLanguage);
  const setSelectedLanguage = useUiStore((s) => s.setSelectedLanguage);
  const showDrafts = useUiStore((s) => s.showDrafts);
  const setShowDrafts = useUiStore((s) => s.setShowDrafts);
  const contextOrg = useUiStore((s) => s.contextOrg);
  const setContextOrg = useUiStore((s) => s.setContextOrg);

  // Admins and cross-org super-admins bypass per-row rights, so treat
  // both verb rights as "*" for them and let one set of gates serve
  // every caller (mirrors modes.tsx):
  //   - admin (#249): the worker's gate trumps per-row language rights
  //     for anyone with admin powers — rights scope non-admin shepherds,
  //     while admins administer the whole org's language catalog.
  //   - cross-org: shepherd rights are scoped to the user's home org and
  //     don't translate to a foreign namespace (worker PR A carve-out).
  //
  // #181: for non-admin same-org users each verb-perm applies the
  // worker's partner-aware rule (effective* helpers), so a user with
  // `language_rights:"*"` plus only an explicit edit grant sees
  // publish=[] in the UI — matching what the worker sees — not
  // publish="*" via a naive `?? language_rights` fallback (Frank rd-2 P1).
  const isCrossOrg = contextOrg !== null;
  const isAdmin = hasAdminPowers(user);
  const editRights =
    isAdmin || isCrossOrg ? "*" : effectiveLanguageEditRights(user);
  const publishRights =
    isAdmin || isCrossOrg ? "*" : effectiveLanguagePublishRights(user);
  // Zero-rights non-admins still see nothing: #249 scopes org-wide
  // visibility to users who hold at least one verb on at least one row.
  const hasAccess = isCrossOrg || isAdmin || hasAnyLanguageAccess(user);

  // Per-row capability gates passed to LanguageSelector. Admins reach
  // every branch via the "*" short-circuit above.
  const canCreate = hasAnyRights(editRights);
  const canEditSelected =
    selectedLanguage !== null && hasRights(editRights, selectedLanguage);
  const canPublishSelected =
    selectedLanguage !== null && hasRights(publishRights, selectedLanguage);
  const canDeleteSelected = canEditSelected && canPublishSelected;
  // #286 — the org default is one pointer shared by the whole org, so it
  // is admin-only rather than per-row (the worker's PUT gate on
  // /api/config/languages-default enforces the same rule; this is the UI
  // mirror). Cross-org context is super-admin-only, so it carries admin
  // powers by construction.
  const canSetDefault = isAdmin || isCrossOrg;

  // Queries / mutations
  const languagesQuery = useLanguages(contextOrg);
  const languageQuery = useLanguage(selectedLanguage, contextOrg);
  const saveLanguage = useSaveLanguage();
  const deleteLanguage = useDeleteLanguage();
  const scaffoldQuery = useLanguageScaffold(contextOrg);
  // #286 — org default. Its own query rather than the list's
  // `defaultLanguage` echo, because only the dedicated endpoint can tell
  // "no default set" apart from "this worker predates worker#236"; the
  // query resolves (never rejects) on that 404, so a portal running ahead
  // of the worker shows no control instead of an error on page load.
  const orgDefaultQuery = useOrgDefaultLanguage(contextOrg);
  const setOrgDefault = useSetOrgDefaultLanguage();

  // Local document draft (auto-save target).
  //
  // We track `lastSyncedDoc` separately from React Query's cache so that:
  //   1. Edits typed *during* an in-flight save are preserved — the cache
  //      isn't authoritative for "what we've actually saved" because it can
  //      lag the real server state.
  //   2. We can reliably detect "is there still something newer to save?"
  //      after a save settles, by comparing draft to lastSyncedDoc.
  //
  // Sync rule: lastSyncedDoc + draft are pulled from the server only when
  // the *selected language changes* (initial load or a switch). After that,
  // lastSyncedDoc only advances when a save we initiated succeeds (set to
  // the value we sent). The cache invalidation that happens after a mutation
  // never overwrites local edits.
  const [draft, setDraft] = useState("");
  const [lastSyncedDoc, setLastSyncedDoc] = useState("");
  // lastSyncedPublished tracks the published flag we *know* the server holds,
  // for the same reason lastSyncedDoc exists: the React Query cache lags
  // saves we just made. Without this, an autosave that fires right after a
  // Publish/Unpublish click reads stale `published` from the cache and the
  // PUT silently reverts the toggle (Frank P2 review of #93).
  const [lastSyncedPublished, setLastSyncedPublished] = useState(false);
  // The most recently autosaved doc that failed. Used to pause autosave on
  // the same draft until the user edits it again or hits Save manually — a
  // failed save would otherwise retry indefinitely (Frank P2 on PR #122),
  // hammering the API and flickering the error banner because TanStack
  // clears `error` while a retry is `pending`.
  const [lastFailedDoc, setLastFailedDoc] = useState<string | null>(null);
  const [headings, setHeadings] = useState<MarkdownHeading[]>([]);
  const [activeLine, setActiveLine] = useState(-1);
  const editorRef = useRef<MarkdownEditorHandle | null>(null);
  const debouncedDraft = useDebounced(draft, AUTO_SAVE_DEBOUNCE_MS);

  // Same local-mirror rationale as lastSyncedDoc/Published: the label lives in
  // the React Query cache, which lags a create/overwrite that changed it. An
  // autosave must send the label we KNOW we last synced — not a stale
  // languageQuery.data.label — or a save right after an overwrite that set a
  // new label reverts it (codex rd-2 P2).
  const [lastSyncedLabel, setLastSyncedLabel] = useState<string | undefined>(
    undefined
  );

  // Re-sync from the server *only* when the selection changes — never
  // post-save. The ref tracks the language whose contents we last loaded
  // into local state, so we don't repeatedly overwrite the draft each time
  // the cache emits.
  const syncedNameRef = useRef<string | null>(null);
  // A STATE mirror of syncedNameRef, used for render-time gating. The ref gives
  // the sync effect a synchronous guard; the state gives the publish gate a
  // reactive one. A ref alone can't drive render output: switching to a cached
  // language whose document/published/label/failure all equal the current
  // locals makes every setter below a no-op, so nothing re-renders and a
  // ref-derived flag would stay stale forever (codex rd-5).
  const [syncedName, setSyncedName] = useState<string | null>(null);
  // A generation counter bumped ONLY where the sync effect actually re-anchors
  // the editor's locals (the two branches below). A mutation captures it at
  // call time and re-checks it at settle (`classifyMutationSettle`): the product
  // lets the user leave a language and return while a PUT is in flight, and the
  // return re-anchors locals to the reloaded cache, so a settling mutation whose
  // (org, language) pair matches again must NOT stamp its captured (now stale)
  // result — it must reload from the post-PUT cache instead (#307). It is bumped
  // on the RE-ANCHOR, not on selection identity: a first attempt bumping it on
  // every [contextOrg, selectedLanguage] change was reverted (b3b759d → 9a10b51)
  // because a warm-cache return early-returns below without re-anchoring, so the
  // generation moved while the locals stayed put — a false "resync" that staled
  // lastSyncedPublished and reverted the toggle it meant to protect.
  const syncGenRef = useRef(0);
  // Live mirrors of `draft` and `lastSyncedDoc`, read by `reconcileAfterReentry`
  // when a mutation settles: the callback runs after an await, so a render-time
  // closure over these would be stale. Assigned in render (not a hook) because
  // they only feed an async callback, never render output.
  const draftRef = useRef("");
  draftRef.current = draft;
  const lastSyncedDocRef = useRef("");
  lastSyncedDocRef.current = lastSyncedDoc;
  // Reconcile the editor's locals when a successful mutation settles onto a
  // selection whose locals were re-anchored mid-flight ("resync"). Applied
  // SYNCHRONOUSLY in the settle callback — not bounced through the sync effect —
  // so the next render already carries the reconciled locals and no same-commit
  // autosave can PUT the pre-reconcile draft over the save (grok P2). Advances
  // the synced baseline to what was saved (kills the #307 doc/publish revert)
  // and reloads the draft only if the user hasn't typed since the re-anchor
  // (codex P1 — otherwise their newer draft is kept and autosave flushes it).
  const reconcileAfterReentry = useCallback((saved: SavedRow) => {
    const r = reconcileReanchor(
      draftRef.current,
      lastSyncedDocRef.current,
      saved
    );
    if (r.nextDraft !== null) setDraft(r.nextDraft);
    setLastSyncedDoc(r.nextSyncedDoc);
    setLastSyncedPublished(r.nextPublished);
    setLastSyncedLabel(r.nextLabel);
    setLastFailedDoc(null);
    // This re-anchors the baseline (and possibly the draft), so move the
    // generation like every other re-anchor site (the sync effect's reset and
    // re-anchor branches, and the create-install path) — otherwise a mutation
    // captured before this reconcile would wrongly "apply" over it. Unreachable
    // today (create/save/publish share one pending mutation), kept so the
    // invariant holds uniformly.
    syncGenRef.current += 1;
  }, []);
  useEffect(() => {
    if (!selectedLanguage) {
      // Only reset on the actual transition into "no selection". While nothing
      // is selected, a background refetch re-runs this effect (dep:
      // languageQuery.data) and would otherwise re-fire the setters and churn
      // the generation on every refetch. syncedNameRef === null ⟺ the locals
      // are already cleared, so there is nothing to reset.
      if (syncedNameRef.current === null) return;
      syncedNameRef.current = null;
      setSyncedName(null);
      setDraft("");
      setLastSyncedDoc("");
      setLastSyncedPublished(false);
      setLastSyncedLabel(undefined);
      setLastFailedDoc(null);
      // Locals were reset — any in-flight mutation captured a stale generation.
      syncGenRef.current += 1;
      return;
    }
    // Wait for the query data to arrive AND match the current selection
    // before syncing. Without the name check we'd briefly load stale data
    // for the previously selected language during a switch.
    if (!languageQuery.data) return;
    if (languageQuery.data.name !== selectedLanguage) return;
    if (syncedNameRef.current === selectedLanguage) return;
    setDraft(languageQuery.data.document);
    setLastSyncedDoc(languageQuery.data.document);
    setLastSyncedPublished(languageQuery.data.published ?? false);
    setLastSyncedLabel(languageQuery.data.label);
    setLastFailedDoc(null);
    syncedNameRef.current = selectedLanguage;
    setSyncedName(selectedLanguage);
    // Locals were re-anchored to this row's cache — move the generation so any
    // mutation that was in flight across this re-anchor resyncs instead of
    // stamping its captured result (#307).
    syncGenRef.current += 1;
  }, [selectedLanguage, languageQuery.data]);

  const isDirty = draft !== lastSyncedDoc;
  // #487 — true while a code transfer to the selected language is pending,
  // whichever page instance started it (the mutation cache is global, so a
  // page reopened mid-transfer sees it too; bench round 4, Frank). The worker
  // publishes the target partway through a transfer, so until the outcome is
  // known every PUT from this page (autosave, Save, Publish, a code change)
  // would carry a stale `published` and could unpublish the target. Every
  // save path waits on `isSaving`. The mutation stays pending until its own
  // handlers have re-read the row and pinned the cache.
  const queryClient = useQueryClient();
  // Subscribe to the pending transfers' variables and filter by selection
  // here, at render. A selection-dependent filter inside the hook would go
  // stale: useMutationState recomputes only on mutation-cache events, not
  // when its filter changes, so selecting the target mid-transfer would read
  // "not pending" and miss the settle (round 6 review).
  const pendingTransfers = useMutationState({
    filters: { mutationKey: TRANSFER_MUTATION_KEY, status: "pending" },
    select: (m) => m.state.variables,
  });
  const transferPending = pendingTransfers.some((v) =>
    isTransferOf(v, selectedLanguage, contextOrg)
  );
  // Saves wait on ANY pending transfer, not only one to this language: the
  // former owner can be open too, and the worker changes its `published`
  // as well (bench round 5, Frank). The transfer's handlers re-read every
  // open row before it stops pending.
  const anyTransferPending = pendingTransfers.length > 0;
  const isSaving = saveLanguage.isPending || anyTransferPending;
  // When a transfer settles, take the selected language's `published` from
  // the cache the transfer's handlers pinned (the target) or re-read (any
  // other open row). This runs during render, not in an effect:
  // React re-renders before committing, so no effect (the autosave above all)
  // ever sees `isSaving` false with the pre-transfer value. An effect here
  // ran after the autosave in the same commit, and a draft whose debounce
  // had already elapsed was PUT with `published: false` (bench round 5).
  // The page's mirror is otherwise only loaded on a selection change.
  const [prevTransferPending, setPrevTransferPending] =
    useState(anyTransferPending);
  if (prevTransferPending !== anyTransferPending) {
    setPrevTransferPending(anyTransferPending);
    const next = publishedOnTransferSettle({
      wasPending: prevTransferPending,
      pending: anyTransferPending,
      selected: selectedLanguage,
      synced: syncedName,
      cachedPublished: selectedLanguage
        ? queryClient.getQueryData<Language>(
            languageQueryKeys.language(selectedLanguage, contextOrg)
          )?.published
        : undefined,
      current: lastSyncedPublished,
    });
    if (next !== null) setLastSyncedPublished(next);
  }
  const hasSelection = selectedLanguage !== null && languageQuery.data;
  // Local editor state is synced to the CURRENT selection. Gate Publish/Unpublish
  // on this, not on `languageQuery.data?.name === selectedLanguage`: a cache HIT
  // makes the query name match on the first render after a switch, before the
  // sync effect above has loaded this language's document/label — so a Publish
  // in that render would send the PREVIOUS language's draft and label into this
  // one (codex rd-4 P1). Read from `syncedName` STATE, not the ref, so an
  // all-no-op sync still re-renders the gate (codex rd-5).
  const detailReady = syncedName === selectedLanguage;

  // Single save path — both auto-save and the manual Save button funnel
  // through here so the lastSyncedDoc bookkeeping stays consistent.
  // The closure captures the exact `doc` we're sending so onSuccess can
  // bump lastSyncedDoc to that value (not to a re-read of the cache,
  // which may have already moved on if the user kept typing).
  const performSave = useCallback(
    (doc: string) => {
      if (!selectedLanguage) return;
      // The (org, language) this save targets, pinned at call time. A save
      // that settles after a discard-and-switch — or an org switch — must not
      // retarget the NEW selection's shared bookkeeping, so both callbacks
      // gate on `stillOwnsSelection` before touching lastSyncedDoc/
      // lastFailedDoc (grok rd-5; #303 unifies + adds the org dimension).
      const target: SelectionTarget = {
        org: contextOrg,
        language: selectedLanguage,
      };
      // Pinned with the target: a leave-and-return to the same pair while this
      // PUT is in flight re-anchors the locals and moves the generation, so the
      // settle callbacks reconcile from what was saved instead of stamping the
      // stale draft back over the save (#307).
      const targetGen = syncGenRef.current;
      // The exact body we are about to save, captured at call time so the resync
      // path can advance the baseline to it without re-reading state that the
      // re-anchor may have moved.
      const saved: SavedRow = {
        document: doc,
        // Read published from local state, not the React Query cache — the
        // cache lags a just-completed Publish/Unpublish PUT, so reading from
        // `serverPublished` here would silently revert it.
        published: lastSyncedPublished,
        label: lastSyncedLabel,
      };
      saveLanguage.mutate(
        {
          name: selectedLanguage,
          // Org pinned at call time — see handleSetDefault.
          org: contextOrg,
          body: saved,
        },
        {
          onSuccess: () => {
            const action = classifyMutationSettle(
              target,
              liveSelectionTarget(),
              targetGen,
              syncGenRef.current
            );
            // resync: locals were re-anchored mid-flight; advance the baseline
            // to what we saved (keeping a post-re-entry draft) rather than
            // stamping `doc` onto locals whose `draft` no longer matches it,
            // which would leave the row dirty and autosave the stale draft.
            if (action === "resync") return reconcileAfterReentry(saved);
            if (action === "skip") return;
            setLastSyncedDoc(doc);
            setLastFailedDoc(null);
          },
          onError: () => {
            // Only pause autosave on the failed doc if we still own the pair
            // AND never left it — no server write happened, so there is nothing
            // to reconcile on a re-anchor; treat resync like skip.
            if (
              classifyMutationSettle(
                target,
                liveSelectionTarget(),
                targetGen,
                syncGenRef.current
              ) !== "apply"
            )
              return;
            setLastFailedDoc(doc);
          },
        }
      );
    },
    [
      contextOrg,
      reconcileAfterReentry,
      lastSyncedPublished,
      saveLanguage,
      selectedLanguage,
      lastSyncedLabel,
    ]
  );

  // Auto-save when debouncedDraft diverges from what we last saved.
  // Re-runs when an in-flight save settles so a "save in progress, user
  // typed more" scenario flushes the newer edits as soon as the first
  // save returns.
  //
  // The `lastFailedDoc` gate pauses autosave for a draft that already
  // failed once — without it, the effect would re-fire as soon as
  // `isPending` flips back to false, putting us in an indefinite retry
  // loop that hammers the API and flickers the error banner. The user
  // recovers by either (a) editing the draft (changes `debouncedDraft`)
  // or (b) clicking Save manually (which routes through `flushSave` and
  // explicitly retries the failed doc).
  useEffect(() => {
    if (!selectedLanguage) return;
    if (isSaving) return;
    // Local editor state must belong to the current selection. On a
    // discard-and-switch the selection flips to B in a render where `draft`,
    // `lastSyncedLabel` and `lastSyncedPublished` are still A's, before the sync
    // effect loads B — saving in that window PUTs A's document onto B (grok
    // rd-5). Same gate the publish control uses.
    if (syncedName !== selectedLanguage) return;
    // A debounced snapshot that hasn't caught up to `draft` is a value from
    // the past — writing it would undo an out-of-band change (an overwrite
    // reset, or a language switch) that already advanced `draft`/lastSyncedDoc.
    // Same refusal the modes editor extracted as `shouldAutoSaveDraft`
    // (lib/autosave-gate) after the priority-panel Apply race; grok rd-2 flagged
    // the identical lag here (overwrite → republish, cross-language draft bleed).
    if (debouncedDraft !== draft) return;
    if (debouncedDraft === lastSyncedDoc) return;
    if (debouncedDraft === lastFailedDoc) return;
    // #349 — never autosave a blank over a stored document with content; the
    // modes editor refuses the same in `shouldAutoSaveDraft`. Save still can.
    if (wouldBlankStoredDocument(debouncedDraft, lastSyncedDoc)) return;
    // Frank rd-2 P2: skip autosave when the user has no edit rights on
    // the selected row. Without this gate, a publish-only shepherd's
    // accidental keystroke triggers an autosave that 403s — the
    // editor below is also rendered readOnly so this branch only
    // fires if the gate state changed mid-edit.
    if (!canEditSelected) return;
    performSave(debouncedDraft);
  }, [
    draft,
    debouncedDraft,
    isSaving,
    lastSyncedDoc,
    lastFailedDoc,
    performSave,
    selectedLanguage,
    syncedName,
    canEditSelected,
  ]);

  const flushSave = useCallback(() => {
    if (!isDirty || isSaving) return;
    if (!canEditSelected) return;
    // Same selection-ownership gate as autosave: never flush A's locals onto B
    // during the render window after a discard-and-switch (grok rd-5).
    if (syncedName !== selectedLanguage) return;
    performSave(draft);
  }, [
    canEditSelected,
    draft,
    isDirty,
    isSaving,
    performSave,
    syncedName,
    selectedLanguage,
  ]);

  // Block route changes while there are pending edits or an in-flight save.
  // The blocker fires only when navigating to a different pathname (selecting
  // a different language stays on /languages and is handled separately below).
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      (isDirty || isSaving) &&
      currentLocation.pathname !== nextLocation.pathname
  );

  // Pending language switch within the same page — guards against losing
  // edits when picking a different language from the dropdown.
  const [pendingSwitch, setPendingSwitch] = useState<string | null>(null);
  // Parallel to `pendingSwitch` but at the org-context layer. Outer null
  // means "no pending switch"; outer `{ value: X }` means "user picked X
  // but we're holding it behind a confirmation." `value` itself can be
  // null (= switch back to home org), which is why we wrap rather than
  // use a bare `string | null` (Frank P1, PR #186 review).
  const [pendingContextOrg, setPendingContextOrg] = useState<{
    value: string | null;
  } | null>(null);

  const handleSelectLanguage = useCallback(
    (next: string | null) => {
      if (next === selectedLanguage) return;
      if (isDirty || isSaving) {
        setPendingSwitch(next);
        return;
      }
      setSelectedLanguage(next);
    },
    [isDirty, isSaving, selectedLanguage, setSelectedLanguage]
  );

  const handleRequestContextChange = useCallback(
    (next: string | null) => {
      // In-flight org-scoped writes count as "saving": switching context
      // under one would strand the write's result in another org's view
      // (#286 review P2-3). The hooks pin their target org too, so this
      // guard is the user-visible half of a two-layer fix.
      const outcome = decideContextChange(
        contextOrg,
        next,
        isDirty,
        isSaving || setOrgDefault.isPending || deleteLanguage.isPending
      );
      if (outcome === "no-op") return;
      if (outcome === "confirm") {
        setPendingContextOrg({ value: next });
        return;
      }
      setContextOrg(next);
    },
    [
      contextOrg,
      deleteLanguage.isPending,
      isDirty,
      isSaving,
      setContextOrg,
      setOrgDefault.isPending,
    ]
  );

  // Captured from the state that TRIGGERED the dialog would be ideal, but
  // the flags are stable while it's open (the switch is blocked, so no new
  // writes start), so reading them live is equivalent and simpler.
  const contextSwitchCause = contextSwitchReason(
    isDirty,
    isSaving || setOrgDefault.isPending || deleteLanguage.isPending
  );

  const confirmContextSwitch = useCallback(() => {
    if (!pendingContextOrg) return;
    setContextOrg(pendingContextOrg.value);
    setPendingContextOrg(null);
  }, [pendingContextOrg, setContextOrg]);

  const confirmSwitch = useCallback(() => {
    setSelectedLanguage(pendingSwitch);
    setPendingSwitch(null);
  }, [pendingSwitch, setSelectedLanguage]);

  const handleCreateLanguage = useCallback(
    (name: string, label: string) => {
      // Hard gate: never save a blank document. The create button in the
      // selector is also disabled when scaffold isn't ready, but defense
      // in depth — if anything ever programmatically triggers create
      // before scaffold loads (keyboard shortcut, test, debugger), we
      // refuse to save instead of silently committing an empty doc
      // (Frank P2 on PR #106).
      const scaffold = scaffoldQuery.data;
      // Reject (not a silent resolve) so the destructive overwrite dialog stays
      // open and shows the error instead of closing as if it replaced (grok
      // rd-4). The create button is disabled until the scaffold loads, so this
      // is defense in depth (Frank P2 on PR #106).
      if (!scaffold) {
        return Promise.reject(
          new Error("The language template isn't loaded yet — try again.")
        );
      }
      // Pinned before the PUT — see performSave/handleSetPublished. If the user
      // leaves and returns to the row being created while this write is in
      // flight, the generation moves and the re-entry install below defers to a
      // cache reload instead of stamping the scaffold over a re-anchor (#307).
      const targetGen = syncGenRef.current;
      // Returned so the selector's overwrite confirmation can await the write
      // and render failures inline (grok F2 / #102).
      return saveLanguage
        .mutateAsync({
          name,
          org: contextOrg,
          body: {
            label: label || undefined,
            document: scaffold.document,
            published: false,
          },
        })
        .then(() => {
          // Bail if the ORG context switched during the in-flight PUT: the
          // discard-and-switch dialog nulls selectedLanguage, and treating that
          // as "empty editor, land here" would install org A's scaffold and
          // autosave it onto org B's row (grok rd-6). Only land on the same org.
          if (useUiStore.getState().contextOrg !== contextOrg) return;
          // Read the LIVE selection, not the click-time closure value: the user
          // can switch languages during the in-flight PUT (the switch dialog
          // offers "discard and switch" while saving), and acting on a stale
          // `selectedLanguage` would skip the local install for the row now on
          // screen, or yank the selection off a row they moved to (grok rd-4).
          const liveSelection = useUiStore.getState().selectedLanguage;
          // Never re-scaffold onto a DIFFERENT language while one is open:
          // auto-selecting it would couple the two through the autosave debounce
          // register and could show a stale cache read over the scaffold just
          // written (grok rd-2 F2). Leave the selection put; the new language is
          // in the dropdown either way.
          if (name !== liveSelection && liveSelection !== null) return;
          // Re-entry of the open row during the create PUT: the locals were
          // re-anchored (generation moved). Advance the baseline to the created
          // row rather than stamping the scaffold we captured, which could sit
          // stale under a draft the return re-anchored (#307). Only for the
          // overwrite path (name === live); the empty-editor landing
          // (live === null) keeps selecting the new slug below, which drives the
          // sync effect to adopt the cache.
          if (name === liveSelection && targetGen !== syncGenRef.current) {
            reconcileAfterReentry({
              document: scaffold.document,
              published: false,
              label: label || undefined,
            });
            return;
          }
          // Otherwise we are landing on `name` — replacing the language being
          // VIEWED, or selecting the freshly written one from an empty editor.
          // Install the scaffold state locally and PIN syncedNameRef so the sync
          // effect won't overwrite it: without this the next keystroke
          // republishes the old document (grok rd-2 F1), or a stale cache read
          // for a previously-visited language reloads its old doc over the
          // scaffold (codex rd-3 P1). The label is mirrored for the same reason
          // (codex rd-2 P2). (#249 — creation is an ordinary admin write.)
          setDraft(scaffold.document);
          setLastSyncedDoc(scaffold.document);
          setLastSyncedPublished(false);
          setLastSyncedLabel(label || undefined);
          setLastFailedDoc(null);
          syncedNameRef.current = name;
          setSyncedName(name);
          // This install re-anchors the locals just like the sync effect, so
          // move the generation too — otherwise a mutation captured before the
          // install would wrongly "apply" over the scaffold (grok P3: the third
          // re-anchor path). Unreachable via the UI today (create/save/publish
          // share one pending mutation), but the invariant now holds uniformly.
          syncGenRef.current += 1;
          if (name !== liveSelection) setSelectedLanguage(name);
        });
    },
    [
      contextOrg,
      reconcileAfterReentry,
      saveLanguage,
      scaffoldQuery.data,
      setSelectedLanguage,
    ]
  );

  const handleSetPublished = useCallback(
    async (name: string, published: boolean) => {
      // Send the current draft for the selected language so an unsaved doc
      // edit lands in the same request as the publish toggle. Bookkeep both
      // lastSyncedDoc and lastSyncedPublished on success — without the
      // latter, a subsequent autosave would read stale `published` from the
      // cache and revert this toggle.
      //
      // mutateAsync so the selector's destructive-confirmation dialog can
      // await + render inline errors (#102).
      const isSelected = name === selectedLanguage;
      const doc = isSelected ? draft : (languageQuery.data?.document ?? "");
      // Capture the target AND the generation BEFORE the await — `name`/
      // `contextOrg` are call-time values, and the generation pins "this exact
      // visit" so a leave-and-return to the same pair mid-PUT resyncs rather
      // than stamps (#307; the pre-await capture also closes the #305 P3 where
      // the target was read after the await).
      const target: SelectionTarget = { org: contextOrg, language: name };
      const targetGen = syncGenRef.current;
      await saveLanguage.mutateAsync({
        name,
        org: contextOrg,
        body: { label: lastSyncedLabel, document: doc, published },
      });
      // Only bookkeep locals if we're STILL on the (org, language) this toggle
      // targeted AND haven't left-and-returned since — a discard-and-switch, an
      // org switch to a same-slug namespace, or a re-entry would otherwise stamp
      // this row's published flag and document onto the current selection, which
      // the next autosave then PUTs (grok rd-6 + re-entry #307). Same unified
      // gate as performSave (#303).
      const action = classifyMutationSettle(
        target,
        liveSelectionTarget(),
        targetGen,
        syncGenRef.current
      );
      if (action === "resync") {
        // The publish PUT succeeded; advance the baseline to the new flag so a
        // post-re-entry autosave can't revert it, keeping any draft the user
        // typed after returning (codex P1 / grok P2).
        reconcileAfterReentry({
          document: doc,
          published,
          label: lastSyncedLabel,
        });
      } else if (action === "apply") {
        setLastSyncedDoc(doc);
        setLastSyncedPublished(published);
      }
    },
    [
      contextOrg,
      draft,
      reconcileAfterReentry,
      languageQuery.data,
      saveLanguage,
      selectedLanguage,
      lastSyncedLabel,
    ]
  );

  // #487 — save the selected language's code and variant. Same shape as
  // handleSetPublished: the current draft and the published flag we know the
  // server holds ride along, and the settle is gated on the selection being
  // the one this change targeted.
  const handleChangeIdentity = useCallback(
    async (change: LanguageIdentityChange) => {
      if (!selectedLanguage) return;
      const name = selectedLanguage;
      const doc = draft;
      const target: SelectionTarget = { org: contextOrg, language: name };
      const targetGen = syncGenRef.current;
      try {
        await saveLanguage.mutateAsync({
          name,
          org: contextOrg,
          body: {
            label: lastSyncedLabel,
            document: doc,
            published: lastSyncedPublished,
            code: change.code,
            variant: change.variant,
          },
        });
      } catch (e) {
        // The code bar shows this failure inline; clear it from the mutation
        // so the page banner doesn't show it a second time.
        saveLanguage.reset();
        throw e;
      }
      const action = classifyMutationSettle(
        target,
        liveSelectionTarget(),
        targetGen,
        syncGenRef.current
      );
      if (action === "resync") {
        reconcileAfterReentry({
          document: doc,
          published: lastSyncedPublished,
          label: lastSyncedLabel,
        });
      } else if (action === "apply") {
        setLastSyncedDoc(doc);
      }
    },
    [
      contextOrg,
      draft,
      lastSyncedLabel,
      lastSyncedPublished,
      reconcileAfterReentry,
      saveLanguage,
      selectedLanguage,
    ]
  );

  // #487 — super admin: move a language code to the selected language. The
  // transfer mutation's own handlers decide `published` afterwards and pin it
  // in the cache; the effect below copies it into this page's mirror when the
  // transfer settles. Otherwise the next autosave would send
  // `published: false`, unpublish the language and give the code back.
  const transferCode = useTransferLanguageCode();
  // Synchronous: set before the first await, so a second confirm in the same
  // frame is refused even before the pending state has rendered.
  const transferInFlightRef = useRef(false);
  const handleTransferCode = useCallback(
    async (key: string) => {
      const homeOrg = contextOrg ?? user?.org;
      if (!selectedLanguage || !homeOrg) return;
      // An autosave that started while the dialog was open carries
      // `published: false`; landing after the transfer it would unpublish
      // this language and free the code. Read the mutation cache, not
      // render state, so a save that began this frame counts, and so a
      // transfer started by an earlier mount of this page counts too.
      const blocked = transferBlockedReason({
        transferInFlight:
          transferInFlightRef.current ||
          queryClient.isMutating({ mutationKey: TRANSFER_MUTATION_KEY }) > 0,
        mutationsInFlight: queryClient.isMutating(),
      });
      if (blocked) throw new TransferBlockedError(blocked);
      transferInFlightRef.current = true;
      try {
        await transferCode.mutateAsync({
          key,
          org: homeOrg,
          language: selectedLanguage,
          cacheOrg: contextOrg,
          sessionOrg: user?.org ?? null,
        });
      } finally {
        transferInFlightRef.current = false;
      }
    },
    [contextOrg, queryClient, selectedLanguage, transferCode, user?.org]
  );

  // #286 — set (`name`) or clear (`null`) the org default. mutateAsync so
  // the selector's clear-confirmation dialog can await it and render its
  // failure inline (#102 pattern), and so the set path can surface its own
  // message without a page-level banner.
  const handleSetDefault = useCallback(
    async (name: string | null) => {
      // `org` is pinned HERE, at click time, and travels with the request:
      // the hook must not read an ambient key when the mutation settles,
      // or an org-context switch mid-flight lands org A's result in org
      // B's cache (#286 review P2-3).
      await setOrgDefault.mutateAsync({ name, org: contextOrg });
      // The delete dialog's 409 ("may be the org default") is exactly the
      // failure this action fixes. Leaving the mutation error in place
      // would keep asserting the block after the block is gone — the
      // sticky-banner path the review found.
      if (isDefaultBlockedDeleteError(deleteLanguage.error)) {
        deleteLanguage.reset();
      }
    },
    [contextOrg, deleteLanguage, setOrgDefault]
  );

  // Both queries feed the state machine, loading flags included: "no
  // default is set" and "the default points at nothing" are claims about
  // the org, and an unresolved read is not evidence for either. `isError`
  // is threaded separately because 404/501 RESOLVE as unsupported — a
  // rejection here is a real failure and must not masquerade as "this
  // worker doesn't have the feature".
  const defaultState = useMemo(
    () =>
      computeLanguageDefaultState({
        orgDefault: orgDefaultQuery.data,
        isPending: orgDefaultQuery.isPending,
        isError: orgDefaultQuery.isError,
        languages: languagesQuery.data?.languages,
      }),
    [
      orgDefaultQuery.data,
      orgDefaultQuery.isPending,
      orgDefaultQuery.isError,
      languagesQuery.data,
    ]
  );

  const handleDeleteLanguage = useCallback(
    async (name: string) => {
      // Org pinned at click time — same reason as handleSetDefault.
      const target: SelectionTarget = { org: contextOrg, language: name };
      await deleteLanguage.mutateAsync({ name, org: contextOrg });
      // Clear the selection ONLY if the deleted row is still the live
      // selection. #302 hardened the other mutation callbacks but left this
      // one reading the click-time closure `selectedLanguage`: a delete of A
      // that settled after the user switched to B (or switched org) would then
      // yank the selection off B. Read live, gated on (org, language) (#303).
      if (stillOwnsSelection(target, liveSelectionTarget())) {
        setSelectedLanguage(null);
      }
    },
    [contextOrg, deleteLanguage, setSelectedLanguage]
  );

  const handleJumpToLine = useCallback((line: number) => {
    editorRef.current?.jumpToLine(line);
  }, []);

  const isLoading =
    languagesQuery.isLoading ||
    (selectedLanguage !== null && languageQuery.isLoading);

  // Separate forbidden errors from generic errors so we can render a
  // permission-specific inline message rather than the raw save-failed text.
  const saveError = saveLanguage.error;
  const deleteError = deleteLanguage.error;
  const loadError =
    languagesQuery.error ||
    (selectedLanguage !== null ? languageQuery.error : null);
  const forbiddenError = useMemo<LanguageForbiddenError | null>(() => {
    if (saveError instanceof LanguageForbiddenError) return saveError;
    if (deleteError instanceof LanguageForbiddenError) return deleteError;
    if (loadError instanceof LanguageForbiddenError) return loadError;
    return null;
  }, [saveError, deleteError, loadError]);
  const error = forbiddenError ? null : loadError;
  // Surface non-forbidden save / delete failures so the user can see *why* a
  // save didn't stick — previously these were silently swallowed, leaving the
  // "Unsaved changes" chip stuck without any explanation.
  // One surface per failure. The org-default 409 is deliberately NOT
  // folded in here: the delete dialog renders it inline and stays open to
  // do so, and a page banner would both duplicate it and outlive it — see
  // src/lib/language-error-surface.ts for the rule and its tests.
  const genericMutationError = useMemo<Error | null>(
    () => selectLanguageMutationBanner(saveError, deleteError),
    [saveError, deleteError]
  );

  // #249 — with the dropdown listing every draft in the org, opening a
  // row you can't edit is an ordinary state rather than an error, so
  // label it instead of showing a save status that will never change.
  const saveStatus = useMemo(() => {
    if (hasSelection && !canEditSelected) return "Read-only";
    if (isSaving) return "Saving…";
    if (isDirty) return "Unsaved changes";
    if (hasSelection) return "Saved";
    return "";
  }, [canEditSelected, hasSelection, isDirty, isSaving]);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader
        title="Languages"
        subtitle="Edit per-language tuning documents. Auto-saves as you type; use Save to flush immediately."
        variant="languages"
      />

      <div className="bg-card border-b">
        <div className="flex flex-wrap items-center gap-3 p-4 sm:p-6">
          <OrgContextSelector onRequestChange={handleRequestContextChange} />
          <div className="min-w-0 flex-1">
            {/* #249 — the dropdown lists EVERY draft in the org,
                unfiltered: a shared catalog only some users could see
                is what made drafts look like they had vanished (#247).
                Rows the user holds no edit right on open read-only via
                `canEditSelected`, and the worker gates every write.
                Deliberately wider than modes, which still filter the
                dropdown for non-admin shepherds. */}
            <LanguageSelector
              languagesData={languagesQuery.data}
              selectedLanguage={selectedLanguage}
              onSelectLanguage={handleSelectLanguage}
              onCreateLanguage={handleCreateLanguage}
              editRights={editRights}
              publishRights={publishRights}
              onDeleteLanguage={handleDeleteLanguage}
              onSetPublished={handleSetPublished}
              isCreating={isSaving}
              isDeleting={deleteLanguage.isPending}
              isSettingPublished={isSaving}
              showDrafts={showDrafts}
              onToggleShowDrafts={setShowDrafts}
              canCreate={canCreate}
              canPublishSelected={canPublishSelected && detailReady}
              canDeleteSelected={canDeleteSelected}
              isScaffoldReady={scaffoldQuery.isSuccess}
              scaffoldError={scaffoldQuery.isError}
              defaultState={defaultState}
              canSetDefault={canSetDefault}
              onSetDefault={handleSetDefault}
              isSettingDefault={setOrgDefault.isPending}
            />
          </div>

          {hasSelection && (
            <div className="flex shrink-0 items-center gap-3">
              <span
                className="text-muted-foreground text-xs tabular-nums"
                aria-live="polite"
              >
                {saveStatus}
              </span>
              <Button
                size="sm"
                onClick={flushSave}
                disabled={!isDirty || isSaving || !canEditSelected}
                title={
                  canEditSelected
                    ? undefined
                    : "You don't have edit rights on this language."
                }
              >
                <Save className="mr-1.5 size-3.5" />
                Save
              </Button>
            </div>
          )}
        </div>
      </div>

      {/* #487 — code, variant and registry owner of the selected language.
          Rendered once the editor's locals are synced to this row, so a
          code change can't carry another language's draft. */}
      {detailReady && languageQuery.data && (contextOrg ?? user?.org) && (
        <LanguageCodeBar
          language={languageQuery.data}
          org={(contextOrg ?? user?.org)!}
          readOnlyReason={
            !canEditSelected
              ? "You don't have edit rights on this language."
              : lastSyncedPublished && !canPublishSelected
                ? "Changing a published language's code needs publish rights."
                : null
          }
          isSuperAdmin={user?.isSuperAdmin === true}
          isSaving={isSaving}
          onChangeIdentity={handleChangeIdentity}
          onTransfer={handleTransferCode}
          isTransferring={transferPending}
        />
      )}

      {error && (
        <div
          className="bg-destructive/10 text-destructive border-destructive border-l-2 px-6 py-3 text-sm"
          role="alert"
        >
          {error.message}
        </div>
      )}

      {genericMutationError && (
        <div
          className="bg-destructive/10 text-destructive border-destructive border-l-2 px-6 py-3 text-sm"
          role="alert"
          aria-live="polite"
        >
          {/* #487 — the worker's 409 is a complete sentence naming the
              owner, so it stands on its own. */}
          {genericMutationError instanceof LanguageCodeConflictError
            ? genericMutationError.message
            : `Save failed: ${genericMutationError.message}`}
        </div>
      )}

      {forbiddenError && (
        <div
          className="bg-destructive/10 text-destructive border-destructive border-l-2 px-6 py-3 text-sm"
          role="alert"
        >
          {forbiddenError.operation === "write"
            ? `You don't have permission to edit "${forbiddenError.languageName}". Contact your admin to request access.`
            : forbiddenError.operation === "delete"
              ? `You don't have permission to delete "${forbiddenError.languageName}".`
              : `You don't have permission to view "${forbiddenError.languageName}".`}
        </div>
      )}

      <div
        className="flex min-h-0 flex-1 overflow-hidden"
        style={{ background: "var(--editor-paper)" }}
      >
        {!hasAccess ? (
          <NoAccessState />
        ) : isLoading ? (
          <div className="text-muted-foreground flex flex-1 flex-col items-center justify-center gap-3">
            <FontAwesomeIcon
              icon={faSpinnerThird}
              className="size-5 animate-spin"
            />
            <p className="text-sm">Loading languages…</p>
          </div>
        ) : !hasSelection ? (
          <EmptyState
            canCreate={canCreate}
            hasAny={(languagesQuery.data?.languages.length ?? 0) > 0}
          />
        ) : (
          <>
            <MarkdownToc
              headings={headings}
              activeLine={activeLine}
              onJump={handleJumpToLine}
            />
            <div className="min-w-0 flex-1 overflow-y-auto">
              <MarkdownEditor
                ref={editorRef}
                value={draft}
                // #349 — which document the draft is, so a switch resets the
                // undo history even onto a document with the same text.
                documentKey={JSON.stringify([contextOrg, selectedLanguage])}
                onChange={setDraft}
                onHeadingsChange={setHeadings}
                onActiveLineChange={setActiveLine}
                readOnly={!canEditSelected}
              />
            </div>
          </>
        )}
      </div>

      <AlertDialog
        open={blocker.state === "blocked"}
        onOpenChange={(open) => {
          if (!open && blocker.state === "blocked") blocker.reset?.();
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Leave with unsaved changes?</AlertDialogTitle>
            <AlertDialogDescription>
              You have edits that haven&rsquo;t finished saving. Leaving now may
              discard them.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => blocker.reset?.()}>
              Stay
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => blocker.proceed?.()}
            >
              Leave anyway
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={pendingSwitch !== null}
        onOpenChange={(open) => {
          if (!open) setPendingSwitch(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Switch language?</AlertDialogTitle>
            <AlertDialogDescription>
              You have unsaved edits to{" "}
              <span className="text-foreground font-medium">
                &ldquo;{selectedLanguage}&rdquo;
              </span>
              . Switching will discard them.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setPendingSwitch(null)}>
              Stay
            </AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={confirmSwitch}>
              Discard and switch
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={pendingContextOrg !== null}
        onOpenChange={(open) => {
          if (!open) setPendingContextOrg(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Switch org context?</AlertDialogTitle>
            <AlertDialogDescription>
              {/* #286 rd-2 P3: the guard now also fires for an in-flight
                  org-scoped write (setting the default, deleting), which
                  is not an unsaved edit. Saying "you have unsaved edits"
                  to someone who hasn't typed anything is a false alarm,
                  and false alarms train people to click through. */}
              {contextSwitchCause === "pending-write" ? (
                <>
                  A change to this org is still saving. Switching now leaves it
                  to finish against{" "}
                  <span className="text-foreground font-medium">
                    {contextOrg ?? "your own org"}
                  </span>{" "}
                  while you look at another org.
                </>
              ) : contextSwitchCause === "both" ? (
                <>
                  You have unsaved edits to{" "}
                  <span className="text-foreground font-medium">
                    &ldquo;{selectedLanguage}&rdquo;
                  </span>{" "}
                  and a change that is still saving. Switching org context will
                  discard the edits.
                </>
              ) : (
                <>
                  You have unsaved edits to{" "}
                  <span className="text-foreground font-medium">
                    &ldquo;{selectedLanguage}&rdquo;
                  </span>
                  . Switching org context will discard them.
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setPendingContextOrg(null)}>
              Stay
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={confirmContextSwitch}
            >
              Discard and switch
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

interface EmptyStateProps {
  canCreate: boolean;
  /** The org's list has entries. #249 dropped the rights filter, so an
      empty list now means the org genuinely has no drafts — the old
      "drafts exist but are hidden from you" copy is unreachable. */
  hasAny: boolean;
}

function EmptyState({ canCreate, hasAny }: EmptyStateProps) {
  return (
    <div className="text-muted-foreground flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
      <p className="text-sm">
        {hasAny
          ? "Pick a language above to start editing."
          : canCreate
            ? "No languages yet. Create one to get started."
            : "No languages are available for your account."}
      </p>
    </div>
  );
}

function NoAccessState() {
  return (
    <div className="text-muted-foreground flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
      <p className="text-sm">
        You don&rsquo;t have access to any languages. Contact your admin to
        request language-shepherd permissions.
      </p>
    </div>
  );
}
