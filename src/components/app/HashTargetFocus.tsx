"use client";

import { useEffect } from "react";

/**
 * Brings the element named by the URL's hash into focus when its id starts with `prefix`, on load
 * and on every hash change. Quick search uses it to open the Booking pages list on one page
 * (`/event-types#page-<id>`). The element needs tabIndex={-1}. It also gets `data-targeted`, a
 * visible highlight that stays until another element is targeted.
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
      target.setAttribute("data-targeted", "");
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
