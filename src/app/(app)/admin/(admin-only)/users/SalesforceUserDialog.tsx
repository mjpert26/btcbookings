"use client";

import { Dialog, DialogCloseButton } from "@/components/ui/Dialog";
import { ActionForm } from "@/components/ui/Form";
import { Input } from "@/components/ui/Field";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { setSalesforceUserLinkAction } from "../../_actions/users";

/**
 * Sets or clears a user's Salesforce User override (spec 3.2). Opened by "Salesforce user…" in
 * the row's More actions menu (UserRowActions), so it is controlled by `open`. Without an
 * override, BTC Scheduler finds the user's Salesforce user by email when it changes a Lead owner.
 */
export function SalesforceUserDialog({
  userId,
  name,
  sfUserId,
  open,
  onOpenChange,
}: {
  userId: string;
  name: string;
  sfUserId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Salesforce user for ${name}`}
      description="Set this only when the person's email differs between BTC Scheduler and Salesforce. When BTC Scheduler changes a Lead owner to this person, it uses this Salesforce user instead of looking one up by email."
    >
      <ActionForm action={setSalesforceUserLinkAction} className="flex flex-col gap-4">
        <input type="hidden" name="userId" value={userId} />
        <Input
          label="Salesforce User Id"
          name="sfUserId"
          defaultValue={sfUserId ?? ""}
          placeholder="005..."
          spellCheck={false}
          autoComplete="off"
          hint="Starts with 005; 15 or 18 characters. Saved as 18 characters."
        />
        <input type="hidden" name="intent" value="save" />
        <div className="flex flex-wrap justify-end gap-2">
          <DialogCloseButton>Cancel</DialogCloseButton>
          <SubmitButton pendingLabel="Saving…">Save</SubmitButton>
        </div>
      </ActionForm>
      {/* A form of its own, so that Enter in the field above always saves. */}
      {sfUserId ? (
        <ActionForm action={setSalesforceUserLinkAction} className="mt-4 flex flex-col gap-2 border-t border-border pt-4">
          <input type="hidden" name="userId" value={userId} />
          <input type="hidden" name="intent" value="clear" />
          <p className="text-sm text-muted">Clearing the override makes BTC Scheduler look up this person&apos;s Salesforce user by email again.</p>
          <div className="flex justify-end">
            <SubmitButton variant="secondary" pendingLabel="Clearing…">
              Clear override
            </SubmitButton>
          </div>
        </ActionForm>
      ) : null}
    </Dialog>
  );
}
