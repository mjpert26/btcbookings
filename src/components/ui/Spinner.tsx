import { cn } from "@/lib/cn";

/** Small decorative spinner for pending buttons. Pair it with a pending label. */
export function Spinner({ className }: { className?: string }) {
  return <span aria-hidden="true" className={cn("size-4 shrink-0 animate-spin rounded-full border-2 border-current border-r-transparent", className)} />;
}
