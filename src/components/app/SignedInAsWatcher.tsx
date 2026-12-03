"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

const CHANNEL = "btc-signed-in-as";
/** Refreshes on focus or visibility are at least this far apart. */
const MIN_GAP_MS = 5_000;

/**
 * Keeps the app layout (the Sign in as banner and the navigation) in step with who is signed
 * in. Layouts do not re-render on client-side navigation, so without this a tab keeps showing
 * whoever was signed in when its layout last rendered. The layout mounts it for admins and
 * while an admin is signed in as someone; `state` comes from signedInAsState().
 *
 * - Each tab announces its state on a BroadcastChannel whenever it changes. A tab that hears a
 *   different state refreshes, so a Sign in as or Return to admin in one tab reaches the others.
 * - A tab refreshes when it becomes visible or focused again (at most every 5 seconds), which
 *   covers anything that changed while it was in the background.
 *
 * A refresh re-renders the server components and keeps client state.
 */
export function SignedInAsWatcher({ state }: { state: string }) {
  const router = useRouter();

  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = (e: MessageEvent) => {
      if (e.data !== state) router.refresh();
    };
    channel.postMessage(state);
    return () => channel.close();
  }, [state, router]);

  useEffect(() => {
    let last = 0;
    const onReturn = () => {
      if (document.visibilityState !== "visible" || Date.now() - last < MIN_GAP_MS) return;
      last = Date.now();
      router.refresh();
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    return () => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
    };
  }, [router]);

  return null;
}
