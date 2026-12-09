/**
 * Motion helpers for client components. Durations and easing match the tokens in
 * src/app/globals.css (--ease-enter, --ease-exit). Every helper does nothing under
 * prefers-reduced-motion and where the Web Animations API is missing.
 */

/** Entering or confirming: fast start, gentle stop. */
export const EASE_ENTER = "cubic-bezier(0.2, 0, 0, 1)";
/** Leaving: gentle start, fast end. */
export const EASE_EXIT = "cubic-bezier(0.4, 0, 1, 1)";

/** Duration of the confirmation pulse, in milliseconds. */
export const PULSE_MS = 180;

/** True when the user asked for reduced motion, or when there is no window (server render). */
export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * A brief scale pulse (1 → 1.06 → 1) on a control whose action just succeeded in place, such as
 * Copy link or Save. Pair it with a text or icon change: the pulse is never the only signal.
 * Returns true when the animation ran.
 */
export function pulse(el: Pick<HTMLElement, "animate"> | null | undefined): boolean {
  if (!el || typeof el.animate !== "function" || prefersReducedMotion()) return false;
  el.animate([{ transform: "scale(1)" }, { transform: "scale(1.06)" }, { transform: "scale(1)" }], {
    duration: PULSE_MS,
    easing: EASE_ENTER,
  });
  return true;
}
