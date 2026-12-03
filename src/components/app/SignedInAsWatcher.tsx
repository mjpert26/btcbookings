"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { signedInAsStateChanged } from "@/lib/impersonation";

const CHANNEL = "btc-signed-in-as";
/** Checks on focus or visibility are at least this far apart. */
const MIN_GAP_MS = 5_000;
/** Returns `{ state }` for the request's session (src/app/api/auth/state/route.ts). */
const STATE_URL = "/api/auth/state";

/**
 * Keeps the app layout (the Sign in as banner and the navigation) in step with who is signed
 * in. Layouts do not re-render on client-side navigation, so without this a tab keeps showing
 * whoever was signed in when its layout last rendered. The layout mounts it for admins and
 * while an admin is signed in as someone; `state` comes from signedInAsState().
 *
 * - Each tab announces its state on a BroadcastChannel whenever it changes. A tab that hears a
 *   different state refreshes, once per announced state, so a Sign in as or Return to admin in
 *   one tab reaches the others.
 * - When a tab becomes visible or focused again (at most every 5 seconds, and not while the
 *   browser is offline) it asks GET /api/auth/state who is signed in and refreshes only when
 *   that differs from its own state, or when the session has ended (`{ state: null }`), so the
 *   refresh sends the tab to sign-in. This covers changes made while it was in the background
 *   that no tab announced, such as an end recorded on the server, a sign-out in another tab or
 *   a role change.
 *
 * A refresh re-renders the server components and keeps client state. A refresh that fails
 * (offline, a 5xx, a new deployment) makes Next.js reload the whole page, which loses unsaved
 * input, so the tab never refreshes because a check failed: errors and unexpected responses
 * are ignored, and the next return checks again.
 */
export function SignedInAsWatcher({ state }: { state: string }) {
  const router = useRouter();
  // The focus listener outlives renders; it reads the latest state through this ref.
  const current = useRef(state);
  useEffect(() => {
    current.current = state;
  }, [state]);

  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(CHANNEL);
    // The announced state this tab already refreshed for. Every other tab announces the new
    // state once its own refresh commits, which can be before this tab's refresh does; those
    // repeats are ignored, so each tab refreshes once per change instead of once per tab. This
    // effect runs again, which resets it, when the tab's own state changes.
    let requested: unknown = null;
    channel.onmessage = (e: MessageEvent) => {
      if (e.data === state || e.data === requested) return;
      requested = e.data;
      router.refresh();
    };
    channel.postMessage(state);
    return () => channel.close();
  }, [state, router]);

  useEffect(() => {
    const unmounted = new AbortController();
    let last = 0;
    const check = async () => {
      try {
        const res = await fetch(STATE_URL, {
          cache: "no-store",
          credentials: "same-origin",
          headers: { accept: "application/json" },
          signal: unmounted.signal,
        });
        if (!res.ok) return;
        const body: unknown = await res.json();
        const reported = body && typeof body === "object" ? (body as { state?: unknown }).state : undefined;
        if (!unmounted.signal.aborted && signedInAsStateChanged(current.current, reported)) router.refresh();
      } catch {
        // Offline, unreachable, aborted or not JSON: keep the page as it is.
      }
    };
    const onReturn = () => {
      if (document.visibilityState !== "visible" || navigator.onLine === false) return;
      if (Date.now() - last < MIN_GAP_MS) return;
      last = Date.now();
      void check();
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    return () => {
      unmounted.abort();
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
    };
  }, [router]);

  return null;
}
