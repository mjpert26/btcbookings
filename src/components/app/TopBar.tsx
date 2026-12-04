"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { RefObject } from "react";
import { breadcrumb, type Nav } from "@/lib/nav";
import { Icon } from "@/components/ui/icons";
import { CopyMyLink } from "@/components/app/CopyMyLink";
import { brand } from "@/theme/brand";

/**
 * The top bar (64 px): below 1024 px the menu button and the logo; from 1024 px the breadcrumb
 * from the navigation ("Admin / People / Users"). Always the quick search button (Ctrl+K, or
 * Cmd+K on macOS) and Copy my link. Below 640 px the search and copy buttons show only their icons.
 */
export function TopBar({
  nav,
  myLink,
  shortcut,
  menuOpen,
  menuButtonRef,
  onOpenMenu,
  onOpenSearch,
}: {
  nav: Nav;
  myLink: string;
  /** The quick search shortcut for this platform (quickSearchShortcut()): "Ctrl K", or "⌘K" on macOS. */
  shortcut: { hint: string; aria: string };
  menuOpen: boolean;
  menuButtonRef: RefObject<HTMLButtonElement | null>;
  onOpenMenu: () => void;
  onOpenSearch: () => void;
}) {
  const pathname = usePathname();
  const crumbs = breadcrumb(nav, pathname);
  return (
    <header className="sticky top-0 z-30 flex h-16 shrink-0 items-center gap-2 border-b border-border bg-surface px-3 sm:gap-3 sm:px-6 2xl:px-8">
      <button
        ref={menuButtonRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={menuOpen}
        onClick={onOpenMenu}
        className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-navy transition-colors hover:bg-hover-tint lg:hidden"
      >
        <Icon name="menu" className="size-6" />
        <span className="sr-only">Open menu</span>
      </button>
      <Link href="/dashboard" className="shrink-0 rounded-lg lg:hidden">
        <Image src={brand.logo.light.src} alt={`${brand.productName} dashboard`} width={brand.logo.light.width} height={brand.logo.light.height} className="h-7 w-auto" />
      </Link>
      {crumbs.length ? (
        <nav aria-label="Breadcrumb" className="hidden min-w-0 lg:block">
          <ol className="flex items-center gap-1.5 text-sm text-muted">
            {crumbs.map((c, i) => {
              const last = i === crumbs.length - 1;
              return (
                <li key={`${i}-${c.label}`} className="flex min-w-0 items-center gap-1.5">
                  {i > 0 ? <span aria-hidden="true">/</span> : null}
                  {c.href ? (
                    <Link href={c.href} className="truncate rounded-sm hover:text-primary hover:underline">
                      {c.label}
                    </Link>
                  ) : (
                    <span aria-current={last ? "page" : undefined} className={last ? "truncate font-semibold text-navy" : "truncate"}>
                      {c.label}
                    </span>
                  )}
                </li>
              );
            })}
          </ol>
        </nav>
      ) : null}
      <div className="ml-auto flex items-center gap-2">
        <button
          type="button"
          onClick={onOpenSearch}
          aria-keyshortcuts={shortcut.aria}
          className="flex h-11 min-w-11 items-center justify-center gap-2.5 rounded-lg border border-border bg-surface-alt px-3 text-sm text-muted transition-colors hover:border-primary/40 hover:text-navy sm:w-72 sm:justify-start lg:w-80 xl:w-96"
        >
          <Icon name="search" className="size-4" strokeWidth={2} />
          <span className="hidden truncate sm:inline">Search pages, people and booking pages</span>
          <span className="sr-only sm:hidden">Search pages, people and booking pages</span>
          <kbd aria-hidden="true" className="ml-auto hidden shrink-0 whitespace-nowrap rounded-md border border-border bg-surface px-1.5 py-0.5 font-sans text-xs text-ink md:inline">
            {shortcut.hint}
          </kbd>
        </button>
        <CopyMyLink url={myLink} />
      </div>
    </header>
  );
}
