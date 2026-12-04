"use client";

import { useEffect } from "react";

/**
 * Brings the element named by the URL's hash into focus when its id starts with `prefix`, on load
 * and on every hash change. Quick search uses it to open the Booking pages list on one page
 * (`/event-types#page-<id>`). The element needs tabIndex={-1}. It also gets `data-targeted`, a
 * visible highlight drawn like the focus ring, so it lasts only while focus is in the element: it
 * goes when focus moves out (markWhileFocused()) or another element is targeted.
 */
export function HashTargetFocus({ prefix }: { prefix: string }) {
  useEffect(() => {
    let timer = 0;
    function apply() {
      let id = "";
      try {
        id = decodeURIComponent(window.location.hash.slice(1));
      } catch {
        return;
      }
      if (!id.startsWith(prefix)) return;
      const target = document.getElementById(id);
      if (!target) return;
      for (const el of document.querySelectorAll("[data-targeted]")) if (el !== target) el.removeAttribute("data-targeted");
      markWhileFocused(target);
      // Focus after the dialog that opened the link (quick search, the menu drawer) has returned
      // focus to its own button.
      window.clearTimeout(timer);
      timer = window.setTimeout(() => target.focus(), 0);
    }
    apply();
    window.addEventListener("hashchange", apply);
    return () => {
      window.removeEventListener("hashchange", apply);
      window.clearTimeout(timer);
    };
  }, [prefix]);
  return null;
}

/** Marked elements, each with the function that cancels its pending focus check. */
const marked = new WeakMap<Element, () => void>();

/**
 * Sets `data-targeted` on `target` and removes it once focus has left the element and its
 * contents. Focus is read after the focusout event, from document.activeElement: moving to
 * another window keeps the active element, so the mark stays.
 */
function markWhileFocused(target: HTMLElement) {
  target.setAttribute("data-targeted", "");
  const cancelPending = marked.get(target);
  if (cancelPending) {
    // Still listening from an earlier mark; a check queued before this mark must not remove it.
    cancelPending();
    return;
  }
  let check = 0;
  const onFocusOut = () => {
    window.clearTimeout(check);
    check = window.setTimeout(() => {
      if (target.contains(document.activeElement)) return;
      target.removeAttribute("data-targeted");
      target.removeEventListener("focusout", onFocusOut);
      marked.delete(target);
    }, 0);
  };
  target.addEventListener("focusout", onFocusOut);
  marked.set(target, () => window.clearTimeout(check));
}
