import { Suspense } from "react";
import { requireUser } from "@/server/auth/session";
import { AppNav } from "@/components/app/AppNav";
import { ImpersonationBanner } from "@/components/app/ImpersonationBanner";
import { ReconnectBanner } from "@/components/app/ReconnectBanner";
import { SignedInAsWatcher } from "@/components/app/SignedInAsWatcher";
import { ToastProvider } from "@/components/ui/Toast";
import { signedInAsState } from "@/lib/impersonation";
import { returnToAdminAction } from "./_actions/impersonation";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  const needsReconnect = user.calendarStatus !== "healthy";
  // While an admin is signed in as this user, every page says so and offers the way back. The
  // banner counts down on the client, because this layout does not re-render on navigation. It
  // is keyed by the end time: a refresh (new msLeft) updates it in place and keeps focus on
  // Return to admin; a new Sign in as mounts a new one.
  const now = new Date();
  const msLeft = user.impersonator ? user.impersonator.expiresAt.getTime() - now.getTime() : 0;
  return (
    <ToastProvider>
      <div className="flex min-h-screen flex-1 flex-col">
        {user.role === "admin" || user.impersonator ? <SignedInAsWatcher state={signedInAsState(user)} /> : null}
        {user.impersonator ? (
          <ImpersonationBanner key={user.impersonator.expiresAt.toISOString()} name={user.name} role={user.role} msLeft={msLeft} returnAction={returnToAdminAction} />
        ) : null}
        <AppNav user={{ name: user.name, email: user.email, slug: user.slug, role: user.role, photoUrl: user.photoUrl }} />
        {needsReconnect ? (
          <Suspense fallback={null}>
            <ReconnectBanner status={user.calendarStatus} blocked={Boolean(user.impersonator)} />
          </Suspense>
        ) : null}
        <main id="main" className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6 sm:py-8 lg:px-8">
          {children}
        </main>
        <footer className="border-t border-border bg-surface py-4 text-center text-xs text-muted">BTC Scheduling · Internal use only</footer>
      </div>
    </ToastProvider>
  );
}
