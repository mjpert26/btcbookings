"use client";

import { Dialog, DialogCloseButton } from "@/components/ui/Dialog";
import { ActionForm } from "@/components/ui/Form";
import { Textarea } from "@/components/ui/Field";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { cancelBookingAction } from "@/app/(app)/bookings/_actions";

/** After the start (admins only) the reason is required: at least 3 characters (spec 6.8). */
export function CancelBooking({ bookingId, inviteeName, afterStart = false }: { bookingId: string; inviteeName: string; afterStart?: boolean }) {
  const effect = `${inviteeName} will receive a cancellation email and the Outlook event will be removed.`;
  return (
    <Dialog
      trigger="Cancel booking"
      triggerVariant="danger"
      title="Cancel this booking?"
      description={afterStart ? `This meeting has started. ${effect} A reason is required.` : effect}
    >
      <ActionForm action={cancelBookingAction} className="space-y-4">
        <input type="hidden" name="bookingId" value={bookingId} />
        {afterStart ? (
          <Textarea
            label="Reason"
            name="reason"
            required
            minLength={3}
            maxLength={500}
            hint="At least 3 characters. Included in the cancellation email and the booking history."
          />
        ) : (
          <Textarea label="Reason (optional)" name="reason" maxLength={500} hint="Included in the cancellation email." />
        )}
        <div className="flex justify-end gap-2">
          <DialogCloseButton>Keep booking</DialogCloseButton>
          <SubmitButton variant="danger" pendingLabel="Cancelling…">
            Cancel booking
          </SubmitButton>
        </div>
      </ActionForm>
    </Dialog>
  );
}
