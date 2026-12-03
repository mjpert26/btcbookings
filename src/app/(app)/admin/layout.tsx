import { requireCapability } from "@/server/auth/session";

/**
 * Every page under /admin requires at least the audit.read capability (admins and managers).
 * Pages in the (admin-only) route group additionally require a global admin in their own
 * layout; the audit log and the time-off list (read-only for managers) are the only pages
 * managers can open. These checks run on the server for each request. The admin pages are in
 * the sidebar (src/lib/nav.ts).
 */
export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  await requireCapability("audit.read");
  return <>{children}</>;
}
