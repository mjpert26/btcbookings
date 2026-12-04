"use client";

import type { FocusEvent, ReactNode } from "react";
import { stickyRevealDelta } from "@/lib/sticky-actions";

/**
 * The scroll box of a Table with `stickyActions`. When a control in another column takes focus
 * under the sticky last column, it scrolls the box until the control and its focus ring clear
 * that column (stickyRevealDelta()).
 */
export function StickyActionsBox({ className, children }: { className: string; children: ReactNode }) {
  return (
    <div className={className} onFocus={revealFocused}>
      {children}
    </div>
  );
}

function revealFocused(e: FocusEvent<HTMLDivElement>) {
  const box = e.currentTarget;
  const control = e.target;
  const sticky = control.closest("tr")?.lastElementChild;
  if (!sticky || sticky.contains(control) || !box.contains(sticky)) return;
  const delta = stickyRevealDelta(control.getBoundingClientRect(), sticky.getBoundingClientRect().left, box.getBoundingClientRect().left);
  if (delta > 0) box.scrollLeft += delta;
}
