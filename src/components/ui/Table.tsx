import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/cn";
import { StickyActionsBox } from "@/components/ui/StickyActionsBox";

/**
 * Responsive data table. Scrolls horizontally on narrow screens; the caption names it for screen
 * readers. The scroll box is positioned, so visually hidden text in the cells (sr-only, absolutely
 * positioned) scrolls with the table instead of widening the page.
 *
 * `stickyActions` keeps the last column (the row actions) in view at the right edge while a table
 * wider than its box scrolls (btc-sticky-actions in globals.css). Its box scrolls a focused control
 * out from under that column (StickyActionsBox).
 */
export function Table({
  caption,
  children,
  className,
  captionVisible = false,
  stickyActions = false,
}: {
  caption: string;
  children: ReactNode;
  className?: string;
  captionVisible?: boolean;
  stickyActions?: boolean;
}) {
  const boxClass = cn("relative w-full overflow-x-auto", stickyActions && "btc-sticky-actions", className);
  const table = (
    <table className="w-full min-w-[36rem] border-collapse text-left text-sm">
      <caption className={cn(captionVisible ? "pb-2 text-left text-sm font-semibold text-navy" : "sr-only")}>{caption}</caption>
      {children}
    </table>
  );
  return stickyActions ? <StickyActionsBox className={boxClass}>{table}</StickyActionsBox> : <div className={boxClass}>{table}</div>;
}

// Cells: 12 px between columns and 20 px at the card's edges, as in the approved mockup, so wide
// tables keep their row actions in view beside the sidebar at 1280 px.

export function THead({ children }: { children: ReactNode }) {
  return <thead className="border-b border-border text-xs uppercase tracking-[0.06em] text-muted">{children}</thead>;
}

export function TBody({ children }: { children: ReactNode }) {
  return <tbody className="divide-y divide-border/70">{children}</tbody>;
}

export function TR({ className, ...props }: ComponentProps<"tr">) {
  return <tr className={cn("align-top transition-colors hover:bg-hover-tint/60", className)} {...props} />;
}

export function TH({ className, scope = "col", ...props }: ComponentProps<"th">) {
  return <th scope={scope} className={cn("px-3 py-3.5 font-semibold first:pl-5 last:pr-5", className)} {...props} />;
}

export function TD({ className, ...props }: ComponentProps<"td">) {
  return <td className={cn("px-3 py-3.5 text-ink first:pl-5 last:pr-5", className)} {...props} />;
}
