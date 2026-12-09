"use client";

import { useEffect, useState } from "react";
import { useFormStatus } from "react-dom";
import { useRouter } from "next/navigation";
import { Spinner } from "@/components/ui/Spinner";
import { impersonationBannerIntro, minutesLeftWarning, wholeMinutes } from "@/lib/impersonation";
import type { Role } from "@/lib/permissions";

/** How often the minutes left are recomputed, and how often an overdue refresh is retried. */
const TICK_MS = 15_000;

/**
 * Shown at the top of every internal page while an admin is signed in as someone else
 * ("Sign in as"). It does not take focus. It reads as impersonationBannerText(): the sentence
 * and then "{N} min left.". For screen readers it is a landmark region ("Signed in as"); only
 * the sentence is a live status, so it is announced when the banner appears but not re-read as
 * the minutes change. A visually hidden polite live region says "{N} min left." at 5 and 1
 * minutes (minutesLeftWarning()) and is empty otherwise.
 *
 * Layouts do not re-render on client-side navigation, so the banner keeps its own count:
 * `msLeft` is measured on the server when the layout renders (so a wrong client clock does not
 * matter), the first render uses the same whole minutes as the server (so hydration matches),
 * and the count is recomputed every 15 seconds. When the time is up it refreshes the route; the
 * server then ends the impersonation and renders the admin again. A refresh passes a new
 * `msLeft`, and the effect restarts the count from it. The layout keys the banner by the end
 * time, not by `msLeft`, so a refresh updates it in place and keyboard focus on Return to admin
 * survives; a new Sign in as mounts a new banner.
 */
export function ImpersonationBanner({
  name,
  role,
  msLeft,
  returnAction,
}: {
  name: string;
  role: Role;
  msLeft: number;
  returnAction: () => Promise<void>;
}) {
  const router = useRouter();
  const [minutes, setMinutes] = useState(() => wholeMinutes(msLeft));
  // A refresh renders the layout again with the server's new measure: show it at once (set
  // during render, React's pattern for state that follows a prop); the effect below then
  // restarts the count from it.
  const [measured, setMeasured] = useState(msLeft);
  if (measured !== msLeft) {
    setMeasured(msLeft);
    setMinutes(wholeMinutes(msLeft));
  }

  useEffect(() => {
    const deadline = Date.now() + msLeft;
    let refreshedAt = 0;
    const refresh = () => {
      refreshedAt = Date.now();
      router.refresh();
    };
    const tick = () => {
      const left = deadline - Date.now();
      setMinutes(wholeMinutes(left));
      // Still shown after the deadline: the last refresh failed or the server's clock is behind.
      if (left <= 0 && Date.now() - refreshedAt >= TICK_MS) refresh();
    };
    const interval = window.setInterval(tick, TICK_MS);
    const expiry = window.setTimeout(refresh, Math.max(0, msLeft) + 1000);
    return () => {
      window.clearInterval(interval);
      window.clearTimeout(expiry);
    };
  }, [msLeft, router]);

  return (
    <div role="region" aria-label="Signed in as" className="border-b border-warning bg-warning text-white">
      <div className="mx-auto flex max-w-7xl flex-col gap-2 px-4 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:px-6 lg:px-8">
        <p className="text-sm font-semibold">
          <span role="status">{impersonationBannerIntro({ name, role })}</span>
          {` ${minutes} min left.`}
        </p>
        <p className="sr-only" aria-live="polite" aria-atomic="true">
          {minutesLeftWarning(minutes)}
        </p>
        <form action={returnAction} className="shrink-0">
          <ReturnButton />
        </form>
      </div>
    </div>
  );
}

/** Return to admin, with a pending state while the server action signs the admin back in. */
function ReturnButton() {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      aria-disabled={pending || undefined}
      onClick={(e) => {
        if (pending) e.preventDefault();
      }}
      className="inline-flex h-10 shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-white px-4 text-sm font-semibold text-warning hover:bg-surface-alt focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-white aria-disabled:opacity-80"
    >
      {pending ? <Spinner /> : null}
      Return to admin
    </button>
  );
}
