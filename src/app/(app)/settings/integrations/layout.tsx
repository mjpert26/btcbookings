import { requireAdmin } from "@/server/auth/session";

/**
 * Settings > Integrations (API keys and connected apps) is for admins only, like Admin > *.
 * Others, including an admin signed in as an agent or manager, go to /dashboard?error=forbidden.
 */
export default async function IntegrationsLayout({ children }: { children: React.ReactNode }) {
  await requireAdmin();
  return <>{children}</>;
}
