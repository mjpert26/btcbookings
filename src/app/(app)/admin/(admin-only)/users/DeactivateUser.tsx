"use client";

import { Dialog, DialogCloseButton } from "@/components/ui/Dialog";
import { ActionForm } from "@/components/ui/Form";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { Notice } from "@/components/ui/Toast";
import { setUserActiveAction } from "../../_actions/users";

/**
 * Confirms deactivating a user. Opened by "Deactivate…" in the row's More actions menu
 * (UserRowActions), so it is controlled by `open` and rendered outside the menu panel. It states
 * what deactivation ends and how many upcoming bookings the user hosts, because deactivation does
 * not move or cancel them.
 */
export function DeactivateUser({
  userId,
  name,
  upcomingBookings,
  open,
  onOpenChange,
}: {
  userId: string;
  name: string;
  upcomingBookings: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Deactivate ${name}?`}
      description="They are signed out everywhere, their API keys and connected apps (such as Claude) stop working, and they cannot sign in again. Round-robin skips them and their personal booking pages stop taking bookings. You can reactivate them later; revoked keys stay revoked."
    >
      <ActionForm action={setUserActiveAction} className="flex flex-col gap-4">
        <input type="hidden" name="userId" value={userId} />
        <input type="hidden" name="active" value="false" />
        {upcomingBookings ? (
          <Notice tone="warning" title={`${name} hosts ${upcomingBookings} upcoming booking${upcomingBookings === 1 ? "" : "s"}.`}>
            Deactivating does not move or cancel them. Reassign them first (for team pages, pause {name} on the team with the reassign policy) or cancel them from Bookings.
          </Notice>
        ) : (
          <p className="text-sm text-muted">{name} hosts no upcoming bookings.</p>
        )}
        <div className="flex justify-end gap-2">
          <DialogCloseButton>Cancel</DialogCloseButton>
          <SubmitButton variant="danger" pendingLabel="Deactivating…">
            Deactivate
          </SubmitButton>
        </div>
      </ActionForm>
    </Dialog>
  );
}
