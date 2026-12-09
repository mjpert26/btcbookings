"use client";

import { Dialog, DialogCloseButton } from "@/components/ui/Dialog";
import { ActionForm } from "@/components/ui/Form";
import { Textarea } from "@/components/ui/Field";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { markMerchantNoShowAction, undoMerchantNoShowAction } from "./merchant-no-show-actions";

/** "Mark merchant no-show" with a confirmation and an optional note (spec 6.6). */
export function MarkMerchantNoShow({ bookingId }: { bookingId: string }) {
  return (
    <Dialog
      trigger="Mark merchant no-show"
      triggerVariant="secondary"
      triggerSize="sm"
      title="Mark the merchant as a no-show?"
      description="Use this when the merchant did not join the meeting. The merchant is not told, and you can undo it."
    >
      <ActionForm action={markMerchantNoShowAction} className="space-y-4">
        <input type="hidden" name="bookingId" value={bookingId} />
        <Textarea label="Note (optional)" name="note" maxLength={500} hint="For example, how you tried to reach the merchant. Shown on this booking only." />
        <div className="flex justify-end gap-2">
          <DialogCloseButton>Cancel</DialogCloseButton>
          <SubmitButton pendingLabel="Marking…">Mark no-show</SubmitButton>
        </div>
      </ActionForm>
    </Dialog>
  );
}

/** "Undo" of a merchant no-show, with an optional reason. */
export function UndoMerchantNoShow({ bookingId }: { bookingId: string }) {
  return (
    <Dialog trigger="Undo" triggerVariant="secondary" triggerSize="sm" title="Undo the merchant no-show?" description="The booking no longer counts as a merchant no-show.">
      <ActionForm action={undoMerchantNoShowAction} className="space-y-4">
        <input type="hidden" name="bookingId" value={bookingId} />
        <Textarea label="Reason (optional)" name="reason" maxLength={500} hint="For example, the merchant joined late." />
        <div className="flex justify-end gap-2">
          <DialogCloseButton>Keep it</DialogCloseButton>
          <SubmitButton pendingLabel="Undoing…">Undo no-show</SubmitButton>
        </div>
      </ActionForm>
    </Dialog>
  );
}
