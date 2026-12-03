import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/cn";

/**
 * Responsive data table. Scrolls horizontally on narrow screens; the caption names it for screen
 * readers. The scroll box is positioned, so visually hidden text in the cells (sr-only, absolutely
 * positioned) scrolls with the table instead of widening the page.
 */
export function Table({ caption, children, className, captionVisible = false }: { caption: string; children: ReactNode; className?: string; captionVisible?: boolean }) {
  return (
    <div className={cn("relative w-full overflow-x-auto", className)}>
      <table className="w-full min-w-[36rem] border-collapse text-left text-sm">
        <caption className={cn(captionVisible ? "pb-2 text-left text-sm font-semibold text-navy" : "sr-only")}>{caption}</caption>
        {children}
      </table>
    </div>
  );
}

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
  return <th scope={scope} className={cn("px-4 py-3.5 font-semibold first:pl-5 last:pr-5", className)} {...props} />;
}

export function TD({ className, ...props }: ComponentProps<"td">) {
  return <td className={cn("px-4 py-3.5 text-ink first:pl-5 last:pr-5", className)} {...props} />;
}
