"use client";

import Link from "next/link";
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { buttonClass } from "@/components/ui/Button";
import { ActionForm, useFormState } from "@/components/ui/Form";
import { nextMenuIndex } from "@/components/ui/menu-keys";
import type { FormAction } from "@/lib/form-state";
import { cn } from "@/lib/cn";

type MenuApi = { close: (returnFocus: boolean) => void };
const MenuContext = createContext<MenuApi>({ close: () => {} });

const TONES = { default: "text-ink", danger: "font-semibold text-danger" } as const;
export type MenuItemTone = keyof typeof TONES;

/** Menu items are at least 44 px tall; the focused item has the hover tint. */
function itemClass(tone: MenuItemTone): string {
  return cn(
    "flex min-h-11 w-full items-center gap-2 rounded-lg px-3 text-left text-sm transition-colors",
    "hover:bg-hover-tint focus:bg-hover-tint aria-disabled:cursor-not-allowed aria-disabled:opacity-60",
    TONES[tone],
  );
}

function menuItems(list: HTMLElement | null): HTMLElement[] {
  return list ? Array.from(list.querySelectorAll<HTMLElement>('[role="menuitem"]')) : [];
}

const MENU_BUTTON = '[aria-haspopup="menu"]';

/**
 * Where focus goes when a menu leaves the page while it has focus: the menu button of the next
 * table row (else the previous one), else the nearest element marked `data-focus-fallback`
 * (which needs tabIndex={-1}). Called while the menu is still in the page.
 */
function focusAfterRemoval(button: HTMLElement): HTMLElement | null {
  const row = button.closest("tr");
  for (const step of ["nextElementSibling", "previousElementSibling"] as const) {
    for (let other = row?.[step]; other; other = other[step]) {
      const target = other.querySelector<HTMLElement>(MENU_BUTTON);
      if (target) return target;
    }
  }
  return button.closest<HTMLElement>("[data-focus-fallback]");
}

/**
 * A button that opens a menu of actions (WAI-ARIA menu button).
 *
 * Keyboard: Enter, Space and ArrowDown on the button open the menu on the first item, ArrowUp on
 * the last. In the menu, ArrowDown and ArrowUp move and wrap, Home and End jump, Esc closes and
 * returns focus to the button, Tab closes. A pointer press outside closes. Choosing an item
 * closes the menu and returns focus to the button, except links that navigate.
 *
 * The panel is fixed-positioned next to the button (below it when it fits, else above), so
 * scrolling table containers do not clip it. Do not place a Menu inside an element with a
 * transform, filter or backdrop-filter: that element would become the panel's containing block.
 * The panel stays mounted while closed (hidden), so server action forms inside keep their
 * pending state and their toasts.
 *
 * When the menu leaves the page while it has focus (for example its table row no longer matches a
 * filter after a role change), focus moves to the next or previous row's menu button, else to the
 * nearest element marked `data-focus-fallback`, instead of falling back to the page itself.
 */
export function Menu({
  label,
  trigger,
  triggerClassName,
  align = "end",
  header,
  panelClassName,
  children,
}: {
  /** Accessible name of the trigger and the menu, for a trigger without text ("More actions for Ana Lopez"). */
  label?: string;
  trigger: ReactNode;
  triggerClassName?: string;
  /** Which edges of the panel and the trigger line up. */
  align?: "start" | "end";
  /** Content above the items, outside the menu role (for example a name and email). */
  header?: ReactNode;
  panelClassName?: string;
  children: ReactNode;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const focusOnOpen = useRef<"first" | "last">("first");

  const close = useCallback((returnFocus: boolean) => {
    setOpen(false);
    if (returnFocus) buttonRef.current?.focus();
  }, []);
  const api = useMemo(() => ({ close }), [close]);

  // Places the panel below the trigger when it fits, else above, inside the window.
  const place = useCallback(() => {
    const button = buttonRef.current;
    const panel = panelRef.current;
    if (!button || !panel) return;
    const b = button.getBoundingClientRect();
    const margin = 8;
    const gap = 4;
    const width = panel.offsetWidth;
    const height = panel.offsetHeight;
    const fitsBelow = b.bottom + gap + height <= window.innerHeight - margin;
    const top = fitsBelow ? b.bottom + gap : Math.max(margin, b.top - gap - height);
    const preferred = align === "end" ? b.right - width : b.left;
    const left = Math.min(Math.max(margin, preferred), Math.max(margin, window.innerWidth - width - margin));
    panel.style.top = `${top}px`;
    panel.style.left = `${left}px`;
  }, [align]);

  // Runs while the menu is being removed and is still in the page (layout effect cleanups run
  // before React removes the elements), so a nearby row can still be found.
  useLayoutEffect(() => {
    const button = buttonRef.current;
    const panel = panelRef.current;
    return () => {
      const active = document.activeElement;
      if (!button || !active || !(button.contains(active) || panel?.contains(active))) return;
      focusAfterRemoval(button)?.focus();
    };
  }, []);

  // Before paint: position the panel, then focus the first or last item.
  useLayoutEffect(() => {
    if (!open) return;
    place();
    const items = menuItems(listRef.current);
    (focusOnOpen.current === "last" ? items[items.length - 1] : items[0])?.focus();
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      close(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, close, place]);

  function show(focus: "first" | "last") {
    focusOnOpen.current = focus;
    setOpen(true);
  }

  function onTriggerKeyDown(e: KeyboardEvent<HTMLButtonElement>) {
    if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      show("first");
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      show("last");
    }
  }

  function onMenuKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Escape") {
      // Also keeps a surrounding <dialog> (the menu drawer) from closing.
      e.preventDefault();
      e.stopPropagation();
      close(true);
      return;
    }
    if (e.key === "Tab") {
      close(false);
      return;
    }
    const items = menuItems(listRef.current);
    const next = nextMenuIndex(e.key, items.indexOf(document.activeElement as HTMLElement), items.length);
    if (next === null) return;
    e.preventDefault();
    items[next]?.focus();
  }

  return (
    <MenuContext value={api}>
      <button
        ref={buttonRef}
        type="button"
        id={`${id}-button`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={`${id}-menu`}
        aria-label={label}
        onClick={() => (open ? close(false) : show("first"))}
        onKeyDown={onTriggerKeyDown}
        className={triggerClassName ?? buttonClass("secondary", "sm")}
      >
        {trigger}
      </button>
      <div ref={panelRef} hidden={!open} className={cn("btc-menu fixed left-0 top-0 z-50 w-64 rounded-xl border border-border bg-surface p-1.5 text-left shadow-overlay", panelClassName)}>
        {header}
        <div
          ref={listRef}
          id={`${id}-menu`}
          role="menu"
          aria-label={label}
          aria-labelledby={label ? undefined : `${id}-button`}
          onKeyDown={onMenuKeyDown}
          className="flex flex-col gap-0.5"
        >
          {children}
        </div>
      </div>
    </MenuContext>
  );
}

/** A menu item that runs `onSelect` (for example opening a dialog). Focus returns to the trigger first. */
export function MenuItem({ onSelect, tone = "default", children }: { onSelect: () => void; tone?: MenuItemTone; children: ReactNode }) {
  const { close } = useContext(MenuContext);
  return (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      className={itemClass(tone)}
      onClick={() => {
        close(true);
        onSelect();
      }}
    >
      {children}
    </button>
  );
}

/** A menu item that is a link. `newTab` opens it in a new tab and says so to screen readers. */
export function MenuLink({ href, newTab = false, children }: { href: string; newTab?: boolean; children: ReactNode }) {
  const { close } = useContext(MenuContext);
  if (newTab) {
    return (
      <a href={href} target="_blank" rel="noopener" role="menuitem" tabIndex={-1} className={itemClass("default")} onClick={() => close(true)}>
        {children}
        <span className="sr-only"> (opens in a new tab)</span>
      </a>
    );
  }
  return (
    <Link href={href} role="menuitem" tabIndex={-1} className={itemClass("default")} onClick={() => close(false)}>
      {children}
    </Link>
  );
}

function MenuSubmit({ tone, pendingLabel, children }: { tone: MenuItemTone; pendingLabel: string; children: ReactNode }) {
  const { pending } = useFormState();
  const { close } = useContext(MenuContext);
  return (
    <button
      type="submit"
      role="menuitem"
      tabIndex={-1}
      aria-disabled={pending || undefined}
      className={itemClass(tone)}
      onClick={(e) => {
        if (pending) {
          e.preventDefault();
          return;
        }
        close(true);
      }}
    >
      {pending ? pendingLabel : children}
    </button>
  );
}

/**
 * A menu item that runs a server action. The menu closes when it is chosen; the form stays
 * mounted, so the result arrives as a toast (success and errors).
 */
export function MenuActionItem({
  action,
  hidden,
  pendingLabel = "Saving…",
  tone = "default",
  children,
}: {
  action: FormAction;
  hidden?: Record<string, string>;
  pendingLabel?: string;
  tone?: MenuItemTone;
  children: ReactNode;
}) {
  return (
    <ActionForm action={action} role="none" showStatus={false} toastErrors>
      {hidden ? Object.entries(hidden).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />) : null}
      <MenuSubmit tone={tone} pendingLabel={pendingLabel}>
        {children}
      </MenuSubmit>
    </ActionForm>
  );
}

/** A menu item that posts a plain form, such as Sign out (POST /api/auth/logout). */
export function MenuPostItem({ action, tone = "default", children }: { action: string; tone?: MenuItemTone; children: ReactNode }) {
  return (
    <form action={action} method="post" role="none">
      <button type="submit" role="menuitem" tabIndex={-1} className={itemClass(tone)}>
        {children}
      </button>
    </form>
  );
}

export function MenuSeparator() {
  return <div role="separator" className="my-1 h-px bg-border" />;
}
