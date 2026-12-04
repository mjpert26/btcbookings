"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useId } from "react";
import { activeItem, type Nav, type NavItem } from "@/lib/nav";
import { Icon } from "@/components/ui/icons";
import { AccountMenu, type AccountUser } from "@/components/app/AccountMenu";
import { brand } from "@/theme/brand";
import { cn } from "@/lib/cn";

/** A section heading without a link (the managers' "Admin"). */
const SECTION_HEADING = "px-2.5 pb-1 pt-1 text-xs font-bold uppercase tracking-[0.12em] text-muted";
/** A group heading inside a section ("People", "Booking flow"). */
const GROUP_HEADING = "px-2.5 pb-1 pt-2 text-xs font-semibold text-navy";

/**
 * The sidebar: the logo and product name (to /dashboard), one "Main" navigation built from
 * navFor() and the account menu. Rendered as the desktop column and inside the menu drawer. The
 * current page's item has aria-current="page" (activeItem(): the longest path-prefix match).
 */
export function Sidebar({ nav, user, myLink }: { nav: Nav; user: AccountUser; myLink: string }) {
  const pathname = usePathname();
  const current = activeItem(nav, pathname)?.id ?? null;
  const id = useId();
  return (
    <div className="flex h-full flex-col gap-4 px-3.5 py-5">
      <Link href="/dashboard" className="flex flex-col items-start gap-1.5 self-start rounded-lg px-2 py-1">
        <Image src={brand.logo.light.src} alt="" width={brand.logo.light.width} height={brand.logo.light.height} className="h-8 w-auto" loading="eager" />
        <span className="text-xs font-semibold tracking-[0.02em] text-navy">{brand.productName}</span>
      </Link>
      {/*
        On short windows the navigation scrolls; btc-scroll-shadows shows that more items lie above
        or below. The 6 px padding (offset by negative margins) and scroll padding keep the 5 px
        focus ring inside the scroll box, which would clip it, also for items Tab scrolls into view.
      */}
      <nav aria-label="Main" className="btc-scroll-shadows -mx-1.5 -mt-1.5 flex min-h-0 flex-1 scroll-py-1.5 flex-col gap-3 overflow-y-auto p-1.5">
        {nav.sections.map((section) => (
          <div key={section.id} className={cn("flex flex-col gap-0.5", section.id !== "main" && "border-t border-border pt-3")}>
            {section.heading ? (
              <p id={`${id}-${section.id}`} className={SECTION_HEADING}>
                {section.heading}
              </p>
            ) : null}
            {section.link ? (
              <ul className="flex flex-col gap-0.5">
                <li>
                  <SidebarLink item={section.link} current={current === section.link.id} />
                </li>
              </ul>
            ) : null}
            {section.groups.map((group, index) => {
              const headingId = group.label ? `${id}-${section.id}-${index}` : section.heading ? `${id}-${section.id}` : undefined;
              return (
                <div key={group.label ?? index} className="flex flex-col gap-0.5">
                  {group.label ? (
                    <p id={headingId} className={GROUP_HEADING}>
                      {group.label}
                    </p>
                  ) : null}
                  <ul aria-labelledby={headingId} className="flex flex-col gap-0.5">
                    {group.items.map((item) => (
                      <li key={item.id}>
                        <SidebarLink item={item} current={current === item.id} />
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
        ))}
      </nav>
      <AccountMenu user={user} myLink={myLink} links={nav.account} />
    </div>
  );
}

function SidebarLink({ item, current }: { item: NavItem; current: boolean }) {
  return (
    <Link
      href={item.href}
      aria-current={current ? "page" : undefined}
      className={cn(
        "flex min-h-10 items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors",
        // Forced colours remove the tint; an outline keeps the current page marked.
        current
          ? "bg-primary-tint font-semibold text-primary forced-colors:outline-2 forced-colors:-outline-offset-2 forced-colors:outline-[Highlight]"
          : "font-medium text-muted hover:bg-hover-tint hover:text-navy",
      )}
    >
      <Icon name={item.icon} className="size-[18px]" />
      {item.label}
    </Link>
  );
}
