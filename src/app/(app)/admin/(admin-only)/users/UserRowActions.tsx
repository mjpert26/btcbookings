"use client";

import { useState } from "react";
import { ActionButton } from "@/components/app/ActionButton";
import { Icon } from "@/components/ui/icons";
import { Menu, MenuActionItem, MenuItem, MenuLink, MenuSeparator } from "@/components/ui/Menu";
import { ROLE_LABEL, type Role } from "@/lib/permissions";
import { startImpersonationAction } from "@/app/(app)/_actions/impersonation";
import { setRoleAction, setUserActiveAction } from "../../_actions/users";
import { DeactivateUser } from "./DeactivateUser";
import { SalesforceUserDialog } from "./SalesforceUserDialog";

const ROLE_ORDER: Role[] = ["user", "manager", "admin"];

/**
 * The actions of one Admin > Users row: one visible action (Sign in as for eligible users,
 * Reactivate for inactive users) and a More actions menu with Add time off, the role changes
 * (none for the last admin), Salesforce user… (the override dialog) and Deactivate…, which opens
 * the confirmation dialog. The dialogs are rendered next to the menu, not inside its panel, so
 * closing the menu does not unmount them. The server actions check everything again
 * (requireAdmin(), last-admin lock, self-deactivation).
 */
export function UserRowActions({
  user,
  isSelf,
  lastAdmin,
  canSignInAs,
}: {
  user: { id: string; name: string; role: Role; isActive: boolean; upcoming: number; sfUserId: string | null };
  isSelf: boolean;
  lastAdmin: boolean;
  canSignInAs: boolean;
}) {
  const [deactivating, setDeactivating] = useState(false);
  const [sfOpen, setSfOpen] = useState(false);
  const canDeactivate = user.isActive && !isSelf && !lastAdmin;
  // A successful deactivation removes the open dialog without closing it. Forget that it was
  // open, so that Reactivate does not show the confirmation again (adjusted during render).
  if (deactivating && !canDeactivate) setDeactivating(false);
  return (
    <div className="flex items-center justify-end gap-1.5">
      {canSignInAs ? (
        <ActionButton action={startImpersonationAction} hidden={{ userId: user.id }} variant="ghost" pendingLabel="Signing in…">
          Sign in as
          <span className="sr-only"> {user.name}</span>
        </ActionButton>
      ) : null}
      {!user.isActive ? (
        <ActionButton action={setUserActiveAction} hidden={{ userId: user.id, active: "true" }} variant="secondary" pendingLabel="Saving…">
          Reactivate
          <span className="sr-only"> {user.name}</span>
        </ActionButton>
      ) : null}
      <Menu
        label={`More actions for ${user.name}`}
        trigger={<Icon name="more" className="size-5" strokeWidth={2.5} />}
        triggerClassName="inline-flex size-10 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-ink transition-colors hover:bg-hover-tint aria-expanded:border-primary aria-expanded:bg-primary-tint aria-expanded:text-primary"
        panelClassName="w-56"
      >
        {user.isActive ? <MenuLink href={`/admin/time-off?user=${user.id}`}>Add time off</MenuLink> : null}
        {lastAdmin
          ? null
          : ROLE_ORDER.filter((r) => r !== user.role).map((r) => (
              <MenuActionItem key={r} action={setRoleAction} hidden={{ userId: user.id, role: r }}>
                Make {ROLE_LABEL[r].toLowerCase()}
              </MenuActionItem>
            ))}
        <MenuItem onSelect={() => setSfOpen(true)}>Salesforce user…</MenuItem>
        {canDeactivate ? (
          <>
            <MenuSeparator />
            <MenuItem tone="danger" onSelect={() => setDeactivating(true)}>
              Deactivate…
            </MenuItem>
          </>
        ) : null}
      </Menu>
      <SalesforceUserDialog userId={user.id} name={user.name} sfUserId={user.sfUserId} open={sfOpen} onOpenChange={setSfOpen} />
      {canDeactivate ? (
        <DeactivateUser userId={user.id} name={user.name} upcomingBookings={user.upcoming} open={deactivating} onOpenChange={setDeactivating} />
      ) : null}
    </div>
  );
}
