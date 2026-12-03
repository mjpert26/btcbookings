/**
 * Role-based permissions shared by the web app, the REST API and the MCP server.
 *
 * Global roles:
 * - admin: everything, including Settings > Integrations, the REST API and the MCP server
 *   (canUseIntegrations()).
 * - manager: reads all bookings, booking pages, teams and the audit log; changes nothing that
 *   belongs to others.
 * - user (shown as "Agent"): their own bookings; views their booking pages and copies their links.
 *
 * Only admins create, edit, turn on or off and delete booking pages ("pages.manage_all"), for
 * themselves, any active user or any team. Team admins (app.team_admins) additionally manage
 * their teams' members, but not their teams' pages. Row-level security enforces data access in
 * the database; these capabilities decide which screens, endpoints and tools are offered and are
 * checked again before every write.
 */

export const ROLES = ["admin", "manager", "user"] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABEL: Record<Role, string> = { admin: "Admin", manager: "Manager", user: "Agent" };

export const CAPABILITIES = {
  /** Read every booking, not only the caller's. */
  "bookings.read_all": ["admin", "manager"],
  /** Read every booking page and team. */
  "pages.read_all": ["admin", "manager"],
  /**
   * Create, edit, turn on or off and delete booking pages: anyone's, including teams' pages, and
   * their variants, questions, hosts, reminders and schedule. Nobody else changes booking pages.
   */
  "pages.manage_all": ["admin"],
  /** Pre-provision users, change roles, deactivate users. */
  "users.manage": ["admin"],
  /** Create teams, link Salesforce queues and Slack channels, change team admins. */
  "teams.manage": ["admin"],
  "audit.read": ["admin", "manager"],
  /** See everyone's time off on Admin > Time off. */
  "time_off.read_all": ["admin", "manager"],
  /** Add and delete time off for any active user. */
  "time_off.manage_all": ["admin"],
  "errors.read": ["admin"],
  /** OAuth clients, allowed callback URLs, webhooks, and other users' API keys. */
  "integrations.manage": ["admin"],
  "salesforce.manage": ["admin"],
  "import.manage": ["admin"],
} as const satisfies Record<string, readonly Role[]>;

export type Capability = keyof typeof CAPABILITIES;

export function can(role: Role, capability: Capability): boolean {
  return (CAPABILITIES[capability] as readonly Role[]).includes(role);
}

/**
 * API keys, connected apps (OAuth consent for MCP clients), the REST API and the MCP server are
 * for admins only. The REST API and MCP server check this on every request with the token
 * owner's current role (src/server/api/token-auth.ts), so a demoted admin's tokens stop working
 * at once. Admin > Integrations (integrations.manage) is separate.
 */
export function canUseIntegrations(role: Role): boolean {
  return role === "admin";
}

/** Shown on the OAuth consent screen, and returned by its action, to a non-admin. */
export const CONNECT_APPS_ADMIN_ONLY = "Only admins can connect apps to BTC Scheduler.";

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}
