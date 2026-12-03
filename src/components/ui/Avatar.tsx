import Image from "next/image";
import { initials } from "@/lib/initials";
import { cn } from "@/lib/cn";

const SIZES = {
  sm: { box: "size-8 text-xs", px: 32 },
  md: { box: "size-9 text-[13px]", px: 36 },
} as const;

/**
 * A person's photo, or their initials on a tint. Decorative (aria-hidden): always shown next to
 * the person's name. `muted` greys it out, for example for an inactive user.
 */
export function Avatar({
  name,
  photoUrl = null,
  size = "md",
  muted = false,
  className,
}: {
  name: string;
  photoUrl?: string | null;
  size?: "sm" | "md";
  muted?: boolean;
  className?: string;
}) {
  const s = SIZES[size];
  return (
    <span
      aria-hidden="true"
      className={cn("grid shrink-0 place-items-center overflow-hidden rounded-full font-bold", s.box, muted ? "bg-surface-alt text-muted" : "bg-primary-tint text-navy", className)}
    >
      {photoUrl ? <Image src={photoUrl} alt="" width={s.px} height={s.px} unoptimized className="size-full object-cover" /> : initials(name)}
    </span>
  );
}
