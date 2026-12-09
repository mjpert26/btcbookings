import { cn } from "@/lib/cn";

/** A grey placeholder block that pulses gently (btc-skeleton-block in globals.css). */
export function SkeletonBlock({ className }: { className?: string }) {
  return <div className={cn("btc-skeleton-block", className)} />;
}

/**
 * Loading placeholder for a page (used by loading.tsx). It stays invisible for the first 150 ms
 * (btc-skeleton), so fast navigations do not flash it, then shows the shape of the page.
 * `variant` picks the body: cards (the default) or a table.
 */
export function PageSkeleton({ variant = "cards", label = "Loading page" }: { variant?: "cards" | "table"; label?: string }) {
  return (
    <div className="btc-skeleton" aria-busy="true">
      <span className="sr-only">{label}</span>
      <div aria-hidden="true">
        <div className="mb-6 flex flex-col gap-2">
          <SkeletonBlock className="h-8 w-56" />
          <SkeletonBlock className="h-4 w-80 max-w-full" />
        </div>
        {variant === "table" ? (
          <div className="rounded-card border border-border bg-surface shadow-card">
            <div className="border-b border-border px-5 py-4">
              <SkeletonBlock className="h-3 w-1/3" />
            </div>
            {Array.from({ length: 6 }, (_, i) => (
              <div key={i} className="flex items-center gap-6 border-b border-border/70 px-5 py-4 last:border-b-0">
                <SkeletonBlock className="h-4 w-28" />
                <SkeletonBlock className="h-4 flex-1" />
                <SkeletonBlock className="hidden h-4 w-40 sm:block" />
                <SkeletonBlock className="h-5 w-20 rounded-full" />
              </div>
            ))}
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {Array.from({ length: 4 }, (_, i) => (
              <div key={i} className="flex flex-col gap-3 rounded-card border border-border bg-surface p-5 shadow-card">
                <SkeletonBlock className="h-5 w-40" />
                <SkeletonBlock className="h-4 w-full" />
                <SkeletonBlock className="h-4 w-2/3" />
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
