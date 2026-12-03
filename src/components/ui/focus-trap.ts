const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]';

/**
 * Keeps Tab and Shift+Tab inside `container` (a modal dialog or drawer), wrapping at either end.
 * Call it from the container's keydown handler. Elements that are hidden or have tabindex -1
 * (for example the items of a closed menu) are skipped; focus on one of those moves to the first
 * (Tab) or last (Shift+Tab) element.
 */
export function trapTab(e: { key: string; shiftKey: boolean; preventDefault(): void }, container: HTMLElement): void {
  if (e.key !== "Tab") return;
  const items = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.tabIndex >= 0 && el.getClientRects().length > 0);
  if (!items.length) {
    e.preventDefault();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement as HTMLElement | null;
  const known = active ? items.includes(active) : false;
  if (e.shiftKey && (!known || active === first)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && (!known || active === last)) {
    e.preventDefault();
    first.focus();
  }
}
