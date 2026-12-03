"use client";

import { Avatar } from "@/components/ui/Avatar";
import { Icon } from "@/components/ui/icons";
import { Menu, MenuLink, MenuPostItem, MenuSeparator } from "@/components/ui/Menu";
import { ROLE_LABEL, type Role } from "@/lib/permissions";
import type { NavItem } from "@/lib/nav";

export type AccountUser = { name: string; email: string; role: Role; photoUrl: string | null };

/**
 * The account button at the bottom of the sidebar (avatar, name, role) and its menu: the name and
 * email, View my booking page (new tab), the account links from navFor() ("API keys and apps"
 * for admins) and Sign out (POST /api/auth/logout).
 */
export function AccountMenu({ user, myLink, links }: { user: AccountUser; myLink: string; links: NavItem[] }) {
  return (
    <Menu
      align="start"
      trigger={
        <>
          <Avatar name={user.name} photoUrl={user.photoUrl} size="md" />
          <span className="flex min-w-0 flex-1 flex-col leading-tight">
            <span className="truncate text-sm font-semibold text-navy">{user.name}</span>
            <span className="text-xs text-muted">{ROLE_LABEL[user.role]}</span>
          </span>
          <Icon name="chevronUpDown" className="size-4 text-muted" />
          <span className="sr-only">Account menu</span>
        </>
      }
      triggerClassName="flex min-h-12 w-full items-center gap-2.5 rounded-xl border border-border bg-surface p-2.5 text-left transition-colors hover:bg-hover-tint aria-expanded:bg-hover-tint"
      panelClassName="w-60"
      header={
        <div className="mb-1 border-b border-border px-3 pb-2 pt-1.5">
          <p className="truncate text-sm font-semibold text-navy">{user.name}</p>
          <p className="truncate text-xs text-muted">{user.email}</p>
        </div>
      }
    >
      <MenuLink href={myLink} newTab>
        <Icon name="externalLink" className="size-4" />
        View my booking page
      </MenuLink>
      {links.map((link) => (
        <MenuLink key={link.id} href={link.href}>
          <Icon name={link.icon} className="size-4" />
          {link.label}
        </MenuLink>
      ))}
      <MenuSeparator />
      <MenuPostItem action="/api/auth/logout" tone="danger">
        <Icon name="signOut" className="size-4" />
        Sign out
      </MenuPostItem>
    </Menu>
  );
}
