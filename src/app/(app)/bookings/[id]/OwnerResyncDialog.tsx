"use client";

import { useState } from "react";
import { Dialog, DialogCloseButton } from "@/components/ui/Dialog";
import { ActionForm } from "@/components/ui/Form";
import { Checkbox, Textarea } from "@/components/ui/Field";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { resyncSalesforceOwnerAction } from "./salesforce-owner-actions";

/**
 * "Re-sync Salesforce owner" (spec 3.6). Shows the last owner sync outcome; after
 * skipped: owner_changed_elsewhere it offers the override, which needs a reason (kept in an
 * admin-only audit entry). The server checks everything again.
 */
export function OwnerResyncDialog({ bookingId, lastOutcome, canOverride }: { bookingId: string; lastOutcome: string | null; canOverride: boolean }) {
  const [override, setOverride] = useState(false);
  return (
    <Dialog
      trigger="Re-sync Salesforce owner"
      triggerSize="sm"
      title="Re-sync Salesforce owner"
      description="Makes the booking's current primary host the owner of its Salesforce Lead again, with the same checks as after a host change."
    >
      <ActionForm action={resyncSalesforceOwnerAction.bind(null, bookingId)} className="flex flex-col gap-4">
        <p className="text-sm">
          <span className="font-medium text-ink">Last owner sync: </span>
          {lastOutcome ?? "None yet."}
        </p>
        {canOverride ? (
          <>
            <Checkbox
              name="override"
              label="Override the Salesforce owner change"
              hint="Someone else owns the Lead now. With the override, the Lead moves to the current host anyway. Parking owner, converted, merged, deleted and Hot Lead rules still apply."
              checked={override}
              onChange={(e) => setOverride(e.target.checked)}
            />
            {override ? (
              <Textarea
                label="Reason"
                name="reason"
                required
                minLength={3}
                maxLength={500}
                rows={3}
                hint="3 to 500 characters. Kept in the admin audit log."
              />
            ) : null}
          </>
        ) : null}
        <div className="flex justify-end gap-2">
          <DialogCloseButton>Cancel</DialogCloseButton>
          <SubmitButton pendingLabel="Queuing…">Re-sync</SubmitButton>
        </div>
      </ActionForm>
    </Dialog>
  );
}
