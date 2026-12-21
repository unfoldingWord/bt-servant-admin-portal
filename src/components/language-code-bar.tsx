// worker#487 — the selected language's ISO 639-3 code, its DCV variant, and
// who holds that code in the global registry. A published language with a
// code reserves it: no other language, in any org, can publish the same code
// until a super admin transfers it.
import { useMemo, useState } from "react";
import { ArrowRightLeft, CircleAlert, CircleCheck } from "lucide-react";

import type { Language, LanguageVariant } from "@/types/language";
import {
  TransferBlockedError,
  codeOwnership,
  searchLanguageCodes,
  type CodeOwnership,
} from "@/lib/language-identity";
import { useLanguageCodes, useLanguageRegistry } from "@/hooks/use-languages";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

export interface LanguageIdentityChange {
  code: string | null;
  variant: LanguageVariant | null;
}

interface LanguageCodeBarProps {
  language: Language;
  /** The org whose language this is (the context org, or the user's own). */
  org: string;
  /** Why the code and variant are read-only for this user, or null. */
  readOnlyReason: string | null;
  isSuperAdmin: boolean;
  isSaving: boolean;
  /** Saves the code and variant; rejects with the worker's message. */
  onChangeIdentity: (change: LanguageIdentityChange) => Promise<void>;
  /** Moves `key` to this language (super admin); rejects with a message. */
  onTransfer: (key: string) => Promise<void>;
  isTransferring: boolean;
}

const errorText = (e: unknown) =>
  e instanceof Error ? e.message : "Something went wrong. Try again.";

export function LanguageCodeBar({
  language,
  org,
  readOnlyReason,
  isSuperAdmin,
  isSaving,
  onChangeIdentity,
  onTransfer,
  isTransferring,
}: LanguageCodeBarProps) {
  const registry = useLanguageRegistry();
  const canEdit = readOnlyReason === null;
  const [pickerOpen, setPickerOpen] = useState(false);
  const [variantError, setVariantError] = useState<string | null>(null);
  // The owner the open transfer dialog is about, captured when it opened.
  const [transferOf, setTransferOf] = useState<TransferAsk | null>(null);
  const ownership = codeOwnership(language, org, registry.data);
  const hasCode = Boolean(language.code);

  const toggleVariant = (on: boolean) => {
    if (!language.code) return;
    setVariantError(null);
    onChangeIdentity({
      code: language.code,
      variant: on ? "dcv" : null,
    }).catch((e: unknown) => setVariantError(errorText(e)));
  };

  return (
    <div className="bg-muted/40 flex flex-wrap items-center gap-x-5 gap-y-2 border-b px-4 py-2.5 text-sm sm:px-6">
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground text-xs">Language code</span>
        <Button
          variant="outline"
          size="sm"
          className="h-7 font-mono tracking-wide"
          onClick={() => setPickerOpen(true)}
          disabled={!canEdit || isSaving}
          title={readOnlyReason ?? undefined}
        >
          {language.code ?? "Set code"}
        </Button>
      </div>

      <label className="flex items-center gap-2">
        <Switch
          checked={language.variant === "dcv"}
          onCheckedChange={toggleVariant}
          disabled={!canEdit || !hasCode || isSaving}
          aria-label="DCV variant"
        />
        <span className={hasCode ? "" : "text-muted-foreground"}>
          DCV variant
        </span>
      </label>

      <OwnershipStatus
        ownership={ownership}
        published={language.published === true}
        registryFailed={registry.isError}
      />

      {isSuperAdmin && ownership.kind === "held-elsewhere" && (
        <Button
          variant="ghost"
          size="sm"
          className="h-7"
          onClick={() =>
            setTransferOf({
              key: ownership.key,
              from: { org: ownership.org, language: ownership.language },
            })
          }
          disabled={isSaving}
          title={isSaving ? "Wait for the save to finish." : undefined}
        >
          <ArrowRightLeft className="mr-1.5 size-3.5" />
          Transfer {ownership.key} here
        </Button>
      )}

      {/* A transfer that stopped after pointing the registry here shows as
          "this language owns it", which hides the button above. Re-running
          the transfer to the current owner finishes it (the worker unpublishes
          any copy still listed and clears the leftover list) and changes
          nothing when it already finished, so super admins keep this way in. */}
      {isSuperAdmin && ownership.kind === "holds" && (
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground h-7"
          onClick={() => setTransferOf({ key: ownership.key, from: null })}
          disabled={isSaving}
          title={
            isSaving
              ? "Wait for the save to finish."
              : `Finish a transfer of ${ownership.key} that stopped partway`
          }
        >
          <ArrowRightLeft className="mr-1.5 size-3.5" />
          Finish transfer
        </Button>
      )}

      {/* Mounted while open, not while the code is held elsewhere: a transfer
          that fails partway can flip ownership (the registry may already
          point here), and the dialog must stay to show the error and let the
          super admin run it again. */}
      {transferOf && (
        <TransferDialog
          ask={transferOf}
          language={language}
          org={org}
          onTransfer={onTransfer}
          isTransferring={isTransferring}
          isSaving={isSaving}
          onClose={() => setTransferOf(null)}
        />
      )}

      {variantError && (
        <p className="text-destructive basis-full text-xs" role="alert">
          {variantError}
        </p>
      )}

      <CodePickerDialog
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        language={language}
        isSaving={isSaving}
        onChangeIdentity={onChangeIdentity}
      />
    </div>
  );
}

function OwnershipStatus({
  ownership,
  published,
  registryFailed,
}: {
  ownership: CodeOwnership;
  published: boolean;
  registryFailed: boolean;
}) {
  const muted = "text-muted-foreground text-xs";
  const code = (key: string) => <span className="font-mono">{key}</span>;
  switch (ownership.kind) {
    case "no-code":
      return (
        <p className={muted}>
          Without a code, publishing doesn&rsquo;t reserve this language for
          your org.
        </p>
      );
    case "unknown":
      return registryFailed ? (
        <p className={muted}>
          Couldn&rsquo;t load who owns {code(ownership.key)}.
        </p>
      ) : null;
    case "free":
      return (
        <p className={muted}>
          No one has published {code(ownership.key)} yet.
          {published ? "" : " Publishing this language reserves it."}
        </p>
      );
    case "holds":
      return (
        <p className="flex items-center gap-1.5 text-xs">
          <CircleCheck className="size-3.5 text-[#31ADE3]" aria-hidden />
          This language owns {code(ownership.key)}. No other org can publish it.
        </p>
      );
    case "held-elsewhere":
      return (
        <p className="flex items-center gap-1.5 text-xs">
          <CircleAlert className="size-3.5 text-[#E59D33]" aria-hidden />
          <span>
            {code(ownership.key)} is published by{" "}
            {ownership.sameOrg ? (
              <>&ldquo;{ownership.language}&rdquo; in this org</>
            ) : (
              <span className="font-medium">{ownership.org}</span>
            )}
            . This language can&rsquo;t be published while they own it.
          </span>
        </p>
      );
  }
}

/** What the open transfer dialog is about, captured when it opened. */
interface TransferAsk {
  key: string;
  /** The owner it moves from, or null to finish a transfer to this language. */
  from: { org: string; language: string } | null;
}

function TransferDialog({
  ask,
  language,
  org,
  onTransfer,
  isTransferring,
  isSaving,
  onClose,
}: {
  ask: TransferAsk;
  language: Language;
  org: string;
  onTransfer: (key: string) => Promise<void>;
  isTransferring: boolean;
  /** A save started after the dialog opened (autosave); confirm waits. */
  isSaving: boolean;
  onClose: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  // Whether the last attempt actually ran (a refusal like "wait for the save"
  // didn't, so the button shouldn't say "again").
  const [ran, setRan] = useState(false);
  const name = language.label || language.name;

  const confirm = () => {
    setError(null);
    onTransfer(ask.key)
      .then(onClose)
      .catch((e: unknown) => {
        setRan(!(e instanceof TransferBlockedError));
        setError(errorText(e));
      });
  };

  return (
    <AlertDialog
      open
      onOpenChange={(next) => {
        if (!next && !isTransferring) onClose();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {ask.from
              ? `Transfer ${ask.key} to “${name}”?`
              : `Finish the transfer of ${ask.key}?`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {ask.from ? (
              <>
                This publishes &ldquo;{name}&rdquo; in {org} and makes it the
                owner of {ask.key}. &ldquo;{ask.from.language}&rdquo; in{" "}
                {ask.from.org} becomes a draft, so it stops shaping responses
                for that org&rsquo;s users right away.
              </>
            ) : (
              <>
                Use this if a transfer of {ask.key} to &ldquo;{name}&rdquo;
                stopped partway. It makes sure &ldquo;{name}&rdquo; is published
                and turns any other copy still holding {ask.key} into a draft.
                If the transfer already finished, this only saves the registry
                entry again; no language changes.
              </>
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error && (
          <p
            className="bg-destructive/10 text-destructive border-destructive border-l-2 px-3 py-2 text-sm"
            role="alert"
          >
            {error}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={isTransferring}>
            Cancel
          </AlertDialogCancel>
          {/* Plain Button: AlertDialogAction closes before an error can show (#102). */}
          <Button onClick={confirm} disabled={isTransferring || isSaving}>
            {isTransferring
              ? "Transferring…"
              : error && ran
                ? "Run transfer again"
                : ask.from
                  ? "Transfer"
                  : "Finish transfer"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function CodePickerDialog({
  open,
  onOpenChange,
  language,
  isSaving,
  onChangeIdentity,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  language: Language;
  isSaving: boolean;
  onChangeIdentity: (change: LanguageIdentityChange) => Promise<void>;
}) {
  const codes = useLanguageCodes(open);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const results = useMemo(
    () => searchLanguageCodes(codes.data ?? [], query),
    [codes.data, query]
  );

  const close = (next: boolean) => {
    if (isSaving) return;
    onOpenChange(next);
    if (!next) {
      setQuery("");
      setError(null);
    }
  };

  const save = (code: string | null) => {
    setError(null);
    // A variant needs a code, so clearing the code clears it too.
    const variant = code ? (language.variant ?? null) : null;
    onChangeIdentity({ code, variant })
      .then(() => close(false))
      .catch((e: unknown) => setError(errorText(e)));
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Language code</DialogTitle>
          <DialogDescription>
            Pick the ISO 639-3 code for the specific language, for example{" "}
            <span className="font-mono">arb</span> for Standard Arabic or{" "}
            <span className="font-mono">apc</span> for Levantine Arabic.
          </DialogDescription>
        </DialogHeader>

        <Input
          autoFocus
          placeholder="Search by code or name"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            // Enter saves only an exact code, never "whatever ranks first".
            const exact = results.find(
              (c) => c.code === query.trim().toLowerCase()
            );
            if (e.key === "Enter" && exact && !isSaving) save(exact.code);
          }}
          aria-label="Search language codes"
        />

        <div
          className="-mx-1 max-h-72 overflow-y-auto"
          aria-label="Language codes"
          role="group"
        >
          {codes.isPending && (
            <p className="text-muted-foreground px-2 py-3 text-sm">
              Loading codes…
            </p>
          )}
          {codes.isError && (
            <p className="text-destructive px-2 py-3 text-sm" role="alert">
              Couldn&rsquo;t load the code list. Close this and try again.
            </p>
          )}
          {codes.isSuccess && results.length === 0 && (
            <p className="text-muted-foreground px-2 py-3 text-sm">
              No language matches &ldquo;{query.trim()}&rdquo;.
            </p>
          )}
          {results.map((c) => (
            <button
              key={c.code}
              type="button"
              aria-current={c.code === language.code ? "true" : undefined}
              disabled={isSaving}
              onClick={() => save(c.code)}
              className="hover:bg-accent focus-visible:bg-accent focus-visible:ring-ring flex w-full items-baseline gap-3 rounded-sm px-2 py-1.5 text-left text-sm outline-none focus-visible:ring-2 disabled:opacity-50 aria-[current=true]:font-medium"
            >
              <span className="w-10 shrink-0 font-mono text-[#014263] dark:text-[#70C9CC]">
                {c.code}
              </span>
              <span className="truncate">{c.name}</span>
            </button>
          ))}
        </div>

        {error && (
          <p
            className="bg-destructive/10 text-destructive border-destructive border-l-2 px-3 py-2 text-sm"
            role="alert"
          >
            {error}
          </p>
        )}

        <DialogFooter className="items-center sm:justify-between">
          <p className="text-muted-foreground text-xs">
            Individual languages from SIL&rsquo;s ISO 639-3 list.
          </p>
          {language.code && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => save(null)}
              disabled={isSaving}
            >
              Remove code
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
