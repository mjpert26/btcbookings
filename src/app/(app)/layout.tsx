import { Suspense } from "react";
import { requireUser } from "@/server/auth/session";
import { env } from "@/server/env";
import { isCalendarConnected } from "@/server/graph/org-access";
import { AppShell } from "@/components/app/AppShell";
import { ImpersonationBanner } from "@/components/app/ImpersonationBanner";
import { ReconnectBanner } from "@/components/app/ReconnectBanner";
import { SignedInAsWatcher } from "@/components/app/SignedInAsWatcher";
import { ToastProvider } from "@/components/ui/Toast";
import { signedInAsState } from "@/lib/impersonation";
import { navFor } from "@/lib/nav";
import { returnToAdminAction } from "./_actions/impersonation";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  // Not shown while the Outlook organization connection serves the user's calendar.
  const needsReconnect = user.calendarStatus !== "healthy" && !(await isCalendarConnected(user.id));
  // While an admin is signed in as this user, every page says so and offers the way back. The
  // banner counts down on the client, because this layout does not re-render on navigation. It
  // is keyed by the end time: a refresh (new msLeft) updates it in place and keeps focus on
  // Return to admin; a new Sign in as mounts a new one.
  const now = new Date();
  const msLeft = user.impersonator ? user.impersonator.expiresAt.getTime() - now.getTime() : 0;
  const appBaseUrl = env().APP_BASE_URL;
  return (
    <ToastProvider>
      {user.role === "admin" || user.impersonator ? <SignedInAsWatcher state={signedInAsState(user)} /> : null}
      <AppShell
        // The sidebar shows only what the role can open; every page still checks access itself.
        nav={navFor(user.role)}
        user={{ name: user.name, email: user.email, role: user.role, photoUrl: user.photoUrl }}
        myLink={`${appBaseUrl}/${user.slug}`}
        appBaseUrl={appBaseUrl}
        banner={
          user.impersonator ? (
            <ImpersonationBanner key={user.impersonator.expiresAt.toISOString()} name={user.name} role={user.role} msLeft={msLeft} returnAction={returnToAdminAction} />
          ) : null
        }
        notice={
          needsReconnect ? (
            // A named region, so Reconnect Outlook is inside a landmark like every other control.
            <section aria-label="Outlook connection">
              <Suspense fallback={null}>
                <ReconnectBanner status={user.calendarStatus} blocked={Boolean(user.impersonator)} />
              </Suspense>
            </section>
          ) : null
        }
      >
        {children}
      </AppShell>
    </ToastProvider>
  );
}
