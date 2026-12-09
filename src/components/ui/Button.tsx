import Link from "next/link";
import type { ComponentProps } from "react";
import { cn } from "@/lib/cn";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "subtle";
export type ButtonSize = "sm" | "md" | "lg";

// In forced colours (Windows High Contrast) the background of a filled or ghost button is replaced
// by the page colour, so every variant draws a border there (secondary has one anyway); in normal
// colours nothing changes.
const base =
  "inline-flex items-center justify-center gap-2 rounded-lg font-semibold transition-colors " +
  "disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60 " +
  "focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary whitespace-nowrap forced-colors:border";

const variants: Record<ButtonVariant, string> = {
  primary: "bg-primary text-primary-foreground hover:bg-primary-hover shadow-sm",
  secondary: "border border-border bg-surface text-navy hover:bg-surface-alt hover:border-primary/40",
  ghost: "text-primary hover:bg-primary/10",
  danger: "bg-danger text-white hover:bg-danger/90 shadow-sm",
  subtle: "bg-primary/10 text-navy hover:bg-primary/15",
};

// Small buttons stay 32 px tall in dense layouts; an invisible ::after extends the hit area to
// 40 px (Fitts's law) without moving anything.
const sizes: Record<ButtonSize, string> = {
  sm: "relative h-8 px-3 text-sm after:absolute after:inset-x-0 after:-inset-y-1 after:content-['']",
  md: "h-10 px-4 text-sm",
  lg: "h-12 px-6 text-base",
};

export function buttonClass(variant: ButtonVariant = "primary", size: ButtonSize = "md", className?: string): string {
  return cn(base, variants[variant], sizes[size], className);
}

export function Button({
  variant = "primary",
  size = "md",
  className,
  type = "button",
  ...props
}: ComponentProps<"button"> & { variant?: ButtonVariant; size?: ButtonSize }) {
  return <button type={type} className={buttonClass(variant, size, className)} {...props} />;
}

export function ButtonLink({
  variant = "primary",
  size = "md",
  className,
  ...props
}: ComponentProps<typeof Link> & { variant?: ButtonVariant; size?: ButtonSize }) {
  return <Link className={buttonClass(variant, size, className)} {...props} />;
}
