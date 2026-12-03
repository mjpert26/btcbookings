"use client";

import { usePathname } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { navLinks, type Nav } from "@/lib/nav";
import type { AccountUser } from "@/components/app/AccountMenu";
import { CommandDialog } from "@/components/app/CommandDialog";
import { MobileNav } from "@/components/app/MobileNav";
import { Sidebar } from "@/components/app/Sidebar";
import { TopBar } from "@/components/app/TopBar";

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

/**
 * The internal app's frame: the sidebar (a 256 px column at 1024 px and wider, a drawer below),
 * the top bar and quick search (Ctrl+K, Cmd+K on macOS). The (app) layout renders it after
 * requireUser(). It only hides what a role cannot use; every page checks access itself.
 */
export function AppShell({ nav, user, myLink, appBaseUrl, banner, notice, children }: AppShellProps) {
  const pathname = usePathname();
  const [menuOpen, setMenuOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const links = useMemo(() => navLinks(nav), [nav]);

  // The drawer closes on navigation (state that follows a value is adjusted during render).
  const [shownPath, setShownPath] = useState(pathname);
  if (shownPath !== pathname) {
    setShownPath(pathname);
    setMenuOpen(false);
  }

  // The drawer is for narrow windows: close it when the window becomes 1024 px or wider.
  useEffect(() => {
    if (!menuOpen) return;
    const wide = window.matchMedia("(min-width: 1024px)");
    const onChange = () => {
      if (wide.matches) setMenuOpen(false);
    };
    wide.addEventListener("change", onChange);
    return () => wide.removeEventListener("change", onChange);
  }, [menuOpen]);

  // Ctrl+K (Cmd+K on macOS) opens quick search anywhere in the internal app. With the drawer
  // open, quick search opens above it, and Esc returns to the drawer.
  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen(true);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div className="flex min-h-screen flex-1">
      <div className="sticky top-0 hidden h-screen w-64 shrink-0 border-r border-border bg-surface lg:block">
        <Sidebar nav={nav} user={user} myLink={myLink} />
      </div>
      {menuOpen ? (
        <MobileNav
          onClose={() => {
            setMenuOpen(false);
            menuButtonRef.current?.focus();
          }}
        >
          <Sidebar nav={nav} user={user} myLink={myLink} />
        </MobileNav>
      ) : null}
      <div className="flex min-w-0 flex-1 flex-col">
        {banner}
        <TopBar
          nav={nav}
          myLink={myLink}
          menuOpen={menuOpen}
          menuButtonRef={menuButtonRef}
          onOpenMenu={() => setMenuOpen(true)}
          onOpenSearch={() => setSearchOpen(true)}
        />
        {notice}
        <main id="main" className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6 sm:py-8 lg:px-8">
          {children}
        </main>
      </div>
      <CommandDialog open={searchOpen} onClose={() => setSearchOpen(false)} items={links} appBaseUrl={appBaseUrl} />
    </div>
  );
}
