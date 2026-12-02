"use client";

import { useEffect } from "react";
import { Dialog, DialogCloseButton, useDialogClose } from "@/components/ui/Dialog";
import { ActionForm, useFormState } from "@/components/ui/Form";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { Notice } from "@/components/ui/Toast";
import { goLiveImportedAction } from "../../_actions/import";

const pages = (n: number) => `${n} page${n === 1 ? "" : "s"}`;

/** Closes the surrounding dialog once the form succeeds; the result shows as a toast. */
function CloseOnSuccess() {
  const { state } = useFormState();
  const close = useDialogClose();
  useEffect(() => {
    if (state.status === "success") close();
  }, [state, close]);
  return null;
}

/**
 * "Take everything live" behind a confirmation, because it opens every eligible page at once.
 * Pages without a host who has connected Outlook are skipped, since they would offer no times.
 */
export function GoLiveAll({ ready, skipped }: { ready: number; skipped: number }) {
  const going = ready - skipped;
  return (
    <Dialog
      trigger="Take everything live"
      triggerVariant="primary"
      triggerSize="sm"
      title={`Take ${pages(going)} live?`}
      description="Only pages whose rep, or at least one host of a team page (every required host of a collective page), has connected Outlook go live. Old Calendly links keep working, so the same rep can be booked in both systems."
    >
      <ActionForm action={goLiveImportedAction} className="flex flex-col gap-4">
        <input type="hidden" name="kind" value="all" />
        <CloseOnSuccess />
        {skipped ? (
          <Notice tone="warning" title={`${pages(skipped)} will be skipped.`}>
            No host of these pages has connected Outlook, so they would offer no times. They stay off; take them live per rep or team once a host signs in.
          </Notice>
        ) : null}
        <div className="flex justify-end gap-2">
          <DialogCloseButton>Not yet</DialogCloseButton>
          <SubmitButton variant="primary" pendingLabel="Working…">
            Take {pages(going)} live
          </SubmitButton>
        </div>
      </ActionForm>
    </Dialog>
  );
}

/**
 * Go live for one rep or team when some of its ready pages have no host with a connected
 * Outlook calendar: confirms first, because those pages go live but offer no times.
 */
export function GoLiveWithoutOutlook({ kind, id, name, notConnected }: { kind: "team" | "user"; id: string; name: string; notConnected: number }) {
  return (
    <Dialog
      trigger={
        <>
          Go live<span className="sr-only"> {name}</span>
        </>
      }
      triggerVariant="primary"
      triggerSize="sm"
      title={kind === "user" ? `${name} has not connected Outlook` : `${name} has ${pages(notConnected)} without a connected host`}
      description={
        kind === "user"
          ? `${pages(notConnected)} would go live but offer no times until ${name} signs in and connects Outlook.`
          : `${notConnected === 1 ? "It" : "They"} would go live but offer no times until one of ${notConnected === 1 ? "its" : "their"} hosts signs in and connects Outlook.`
      }
    >
      <ActionForm action={goLiveImportedAction} className="flex flex-col gap-4">
        <input type="hidden" name="kind" value={kind} />
        <input type="hidden" name="id" value={id} />
        <CloseOnSuccess />
        <div className="flex justify-end gap-2">
          <DialogCloseButton>Not yet</DialogCloseButton>
          <SubmitButton variant="primary" pendingLabel="Working…">
            Go live anyway
          </SubmitButton>
        </div>
      </ActionForm>
    </Dialog>
  );
}
