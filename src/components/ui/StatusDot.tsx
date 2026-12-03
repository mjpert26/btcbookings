import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

export type StatusTone = "healthy" | "warning" | "danger" | "neutral";

const DOT: Record<StatusTone, string> = {
  healthy: "bg-success",
  warning: "bg-warning",
  danger: "bg-danger",
  neutral: "bg-muted/40",
};

const TEXT: Record<StatusTone, string> = {
  healthy: "text-ink",
  warning: "font-semibold text-warning",
  danger: "font-semibold text-danger",
  neutral: "text-muted",
};

/** A coloured dot and a text label. The label carries the meaning; the dot is decorative. */
export function StatusDot({ tone, children, className }: { tone: StatusTone; children: ReactNode; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2 text-sm", TEXT[tone], className)}>
      <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", DOT[tone])} />
      {children}
    </span>
  );
}
