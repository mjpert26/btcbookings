import Link from "next/link";
import { hrefWith } from "@/lib/query-href";
import { cn } from "@/lib/cn";

export type FilterChip = {
  /** The parameter value this chip sets, or null for the chip that removes it ("All"). */
  value: string | null;
  label: string;
  count?: number;
};

/**
 * A row of links that each set one query parameter (for example ?role=), keeping the other
 * parameters in `params` (for example the search text). The selected chip has
 * aria-current="true" and, in forced colours, an outline. Each link's accessible name is its
 * label and count ("Agents 4").
 */
export function FilterChips({
  label,
  param,
  chips,
  selected,
  basePath,
  params = {},
  className,
}: {
  label: string;
  param: string;
  chips: FilterChip[];
  selected: string | null;
  basePath: string;
  params?: Record<string, string | null | undefined>;
  className?: string;
}) {
  return (
    <div role="group" aria-label={label} className={cn("flex flex-wrap gap-1 rounded-xl border border-border bg-surface p-1", className)}>
      {chips.map((chip) => {
        const current = chip.value === selected;
        return (
          <Link
            key={chip.value ?? ""}
            href={hrefWith(basePath, { ...params, [param]: chip.value })}
            aria-current={current ? "true" : undefined}
            aria-label={chip.count === undefined ? undefined : `${chip.label} ${chip.count}`}
            className={cn(
              "inline-flex min-h-10 items-center gap-1.5 rounded-lg px-3.5 text-sm font-semibold transition-colors",
              // Forced colours remove the navy background; an outline keeps the chip marked.
              current
                ? "bg-navy text-white forced-colors:outline-2 forced-colors:-outline-offset-2 forced-colors:outline-[Highlight]"
                : "text-muted hover:bg-hover-tint hover:text-navy",
            )}
          >
            {chip.label}
            {chip.count === undefined ? null : (
              <span className={cn("rounded-full px-1.5 text-xs tabular-nums", current ? "bg-white/20 text-white" : "bg-surface-alt text-muted")}>{chip.count}</span>
            )}
          </Link>
        );
      })}
    </div>
  );
}
