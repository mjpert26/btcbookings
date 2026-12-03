"use client";

import type { ReactNode } from "react";
import type { Nav } from "@/lib/nav";
import type { AccountUser } from "@/components/app/AccountMenu";
import { Sidebar } from "@/components/app/Sidebar";

export type AppShellProps = {
  nav: Nav;
  user: AccountUser;
  /** `${APP_BASE_URL}/<slug>`: View my booking page and Copy my link. */
  myLink: string;
  /** APP_BASE_URL, for the public links quick search copies. */
  appBaseUrl: string;
  /** The Sign in as banner, above the top bar. */
  banner: ReactNode;
  /** The Outlook reconnect banner, below the top bar. */
  notice: ReactNode;
  children: ReactNode;
};

/** The internal app's frame: the sidebar column at 1024 px and wider, then the page. */
export function AppShell({ nav, user, myLink, banner, notice, children }: AppShellProps) {
  return (
    <div className="flex min-h-screen flex-1">
      <div className="sticky top-0 hidden h-screen w-64 shrink-0 border-r border-border bg-surface lg:block">
        <Sidebar nav={nav} user={user} myLink={myLink} />
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        {banner}
        {notice}
        <main id="main" className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6 sm:py-8 lg:px-8">
          {children}
        </main>
      </div>
    </div>
  );
}
