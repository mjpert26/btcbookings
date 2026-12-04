/**
 * Role-based permissions shared by the web app, the REST API and the MCP server.
 *
 * Global roles:
 * - admin: everything. The only role that creates, edits, turns on or off and deletes booking
 *   pages ("pages.manage_all"), for themselves, any active user or any team, and the only role
 *   that uses Settings > Integrations, OAuth consent, the REST API and the MCP server
 *   (canUseIntegrations()).
 * - manager: reads all bookings, booking pages, teams, time off and the audit log; changes
 *   nothing that belongs to others. Event types lists every page read-only, with copy links.
 *   No Integrations, REST API or MCP.
 * - user (shown as "Agent"): their own bookings, availability and time off; views their own
 *   booking pages and the pages of the teams where they are an active member or a team admin,
 *   and copies their links; sees only those teams (teamVisibleTo() in
 *   src/server/teams/access.ts). No Integrations, REST API or MCP.
 *
 *   Role     Bookings     Booking pages                Teams                 Integrations, API, MCP
 *   admin    all          all; create and change       all; create and link  yes
 *   manager  all (read)   all (read)                   all (read)            no
 *   user     their own    own and their teams' (read)  their own teams only  no
 *
 * Team admins (app.team_admins) additionally manage their teams' members and branding, but not
 * their teams' booking pages. While an admin is signed in as someone (Sign in as), that person's
 * role applies. Row-level security enforces data access in the database; these capabilities
 * decide which screens, endpoints and tools are offered and are checked again before every
 * write.
 */

export const ROLES = ["admin", "manager", "user"] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABEL: Record<Role, string> = { admin: "Admin", manager: "Manager", user: "Agent" };

export const CAPABILITIES = {
  /** Read every booking, not only the caller's. */
  "bookings.read_all": ["admin", "manager"],
  /**
   * Read every booking page and team. Without it (agents), the Teams pages list and open only
   * the teams where the user is an active member or a team admin, and Event types lists the
   * user's own pages and those teams' pages (src/server/teams/access.ts).
   */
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
  /**
   * Admin > Integrations: OAuth clients, allowed callback URLs, webhooks, and other users' API
   * keys. An admin's own keys and connected apps are canUseIntegrations().
   */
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
