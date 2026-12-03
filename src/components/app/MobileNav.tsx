"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { Icon } from "@/components/ui/icons";
import { trapTab } from "@/components/ui/focus-trap";

/**
 * The menu drawer below 1024 px: a modal <dialog> opened with showModal(), so the page behind is
 * inert and Esc closes it. Focus moves to Close menu and Tab wraps inside. Mounted only while
 * open; AppShell closes it on navigation and returns focus to the menu button when it closes.
 */
export function MobileNav({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    closeRef.current?.focus();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label="Menu"
      onClose={onClose}
      onKeyDown={(e) => {
        if (ref.current) trapTab(e, ref.current);
      }}
      onClick={(e) => {
        // A click on the dimmed page behind the drawer (the dialog's backdrop) closes it.
        if (e.target === ref.current) ref.current?.close();
      }}
      className="m-0 h-dvh max-h-dvh w-72 max-w-[85vw] border-0 border-r border-border bg-surface p-0 text-ink shadow-overlay backdrop:bg-navy/50"
    >
      <div className="relative h-full">
        {/* Top right, beside the sidebar's logo; first in the tab order. */}
        <button
          ref={closeRef}
          type="button"
          onClick={() => ref.current?.close()}
          className="absolute right-3 top-3 z-10 inline-flex size-11 items-center justify-center rounded-lg text-navy transition-colors hover:bg-hover-tint"
        >
          <Icon name="close" className="size-6" />
          <span className="sr-only">Close menu</span>
        </button>
        {children}
      </div>
    </dialog>
  );
}
