"use client";

import { useEffect, useRef, useState } from "react";
import { buttonClass, type ButtonSize, type ButtonVariant } from "@/components/ui/Button";
import { Icon } from "@/components/ui/icons";
import { IconSwap } from "@/components/ui/IconSwap";
import { pulse } from "@/lib/motion";

const RESET_MS = 2500;

/**
 * Copies text to the clipboard. On success the icon crossfades to a check, the label reads
 * `copiedLabel` and the button pulses once; the result is announced through a polite live region.
 */
export function CopyButton({
  text,
  label = "Copy link",
  copiedLabel = "Copied",
  copiedMessage = "Link copied to clipboard",
  failedMessage = "Could not copy the link",
  variant = "secondary",
  size = "sm",
  iconOnlyBelowSm = false,
  srSuffix,
  className,
}: {
  text: string;
  label?: string;
  copiedLabel?: string;
  /** Announced to screen readers after a successful copy. */
  copiedMessage?: string;
  /** Announced to screen readers when the clipboard is not available. */
  failedMessage?: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Below 640 px show only the icon; the label stays the accessible name. */
  iconOnlyBelowSm?: boolean;
  /** Visually hidden text after the label, so several copy buttons on a page have distinct names. */
  srSuffix?: string;
  className?: string;
}) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const button = useRef<HTMLButtonElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const shown = state === "copied" ? copiedLabel : label;

  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function copy() {
    const value = text.startsWith("/") ? `${window.location.origin}${text}` : text;
    try {
      await navigator.clipboard.writeText(value);
      setState("copied");
      pulse(button.current);
    } catch {
      setState("failed");
    }
    // A second click restarts the countdown instead of resetting early.
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState("idle"), RESET_MS);
  }

  return (
    <>
      <button ref={button} type="button" onClick={copy} className={buttonClass(variant, size, className)}>
        <IconSwap swapped={state === "copied"} from={<Icon name="copy" className="size-4" strokeWidth={2} />} to={<Icon name="check" className="size-4" strokeWidth={2} />} />
        {iconOnlyBelowSm ? (
          <>
            <span className="hidden sm:inline">{shown}</span>
            <span className="sr-only sm:hidden">{shown}</span>
          </>
        ) : (
          shown
        )}
        {srSuffix ? <span className="sr-only">{srSuffix}</span> : null}
      </button>
      <span className="sr-only" aria-live="polite">
        {state === "copied" ? copiedMessage : state === "failed" ? failedMessage : ""}
      </span>
    </>
  );
}
