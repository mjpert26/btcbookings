"use client";

import { Dialog, DialogCloseButton } from "@/components/ui/Dialog";
import { ActionForm } from "@/components/ui/Form";
import { Textarea } from "@/components/ui/Field";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { clearRepNoShowAction, keepRepNoShowAction } from "./rep-no-show-actions";

/** The admin's Clear (reason required) and Keep (disputed records) actions on the rep no-show notice. */
export function RepNoShowActions({
  bookingId,
  repName,
  notify,
  canClear,
  canKeep,
}: {
  bookingId: string;
  repName: string;
  notify: boolean;
  canClear: boolean;
  canKeep: boolean;
}) {
  return (
    <div className="flex flex-wrap gap-2 pt-1">
      {canClear ? (
        <Dialog
          trigger="Clear"
          triggerSize="sm"
          title="Clear this rep no-show?"
          description={`The record for ${repName} stays visible as cleared, with your reason.${notify ? " The Salesforce Task is renamed (cleared)." : ""}`}
        >
          <ActionForm action={clearRepNoShowAction} className="space-y-4">
            <input type="hidden" name="bookingId" value={bookingId} />
            <Textarea
              label="Reason"
              name="reason"
              required
              minLength={3}
              maxLength={500}
              hint={notify ? "Shown with the cleared record, also to the rep." : "Shown to admins and managers with the cleared record."}
            />
            <div className="flex justify-end gap-2">
              <DialogCloseButton>Cancel</DialogCloseButton>
              <SubmitButton variant="danger" pendingLabel="Clearing…">
                Clear rep no-show
              </SubmitButton>
            </div>
          </ActionForm>
        </Dialog>
      ) : null}
      {canKeep ? (
        <Dialog
          trigger="Keep"
          triggerSize="sm"
          title="Keep this rep no-show?"
          description="The dispute is closed and the record keeps counting against the rep."
        >
          <ActionForm action={keepRepNoShowAction} className="space-y-4">
            <input type="hidden" name="bookingId" value={bookingId} />
            <Textarea
              label="Note (optional)"
              name="note"
              maxLength={500}
              hint={notify ? "Kept in the booking history, which the rep can read." : "Kept in the admin audit log."}
            />
            <div className="flex justify-end gap-2">
              <DialogCloseButton>Cancel</DialogCloseButton>
              <SubmitButton pendingLabel="Saving…">Keep rep no-show</SubmitButton>
            </div>
          </ActionForm>
        </Dialog>
      ) : null}
    </div>
  );
}
