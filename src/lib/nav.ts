import { can, canUseIntegrations, type Capability, type Role } from "@/lib/permissions";

/**
 * Navigation of the internal app. The sidebar, the top bar breadcrumb and the "Go to" results of
 * quick search all come from navFor(role). An item is shown only to roles that can open its
 * page; the pages still check access on the server (requireUser, requireAdmin,
 * requireCapability, RLS). Pure module: no React and no server code, so it runs on the client.
 * See docs/superpowers/specs/2026-12-03-ui-refresh-navigation-design.md.
 */

/** Icon names; src/components/ui/icons.tsx draws each one. */
export type NavIconName =
  | "dashboard"
  | "bookings"
  | "pages"
  | "availability"
  | "teams"
  | "admin"
  | "users"
  | "timeOff"
  | "homeRouting"
  | "leadRouting"
  | "import"
  | "integrations"
  | "salesforceJobs"
  | "sync"
  | "webhooks"
  | "settings"
  | "audit"
  | "errors"
  | "key";

export type NavItem = {
  /** Stable key, unique in a Nav: "dashboard", "admin.users", "account.apiKeys". */
  id: string;
  label: string;
  href: string;
  icon: NavIconName;
  /** Only `href` itself selects the item, not the pages below it (the Admin overview). */
  exact?: boolean;
  /** More path prefixes that select the item: pages without an item of their own. */
  also?: readonly string[];
};

export type NavGroup = {
  /** Group heading ("People"), or null for a group without one. */
  label: string | null;
  items: NavItem[];
};

export type NavSection = {
  id: "main" | "admin";
  /** Plain-text heading of the section ("Admin" for managers), or null. */
  heading: string | null;
  /** A link shown first in the section (the Admin overview for admins), or null. */
  link: NavItem | null;
  groups: NavGroup[];
};

export type Nav = {
  sections: NavSection[];
  /** Account menu links that depend on permissions ("API keys and apps" for admins). */
  account: NavItem[];
};

/** One breadcrumb entry. `href` is null for headings and for the page being shown. */
export type NavCrumb = { label: string; href: string | null };

/** A navigation link with the headings above it ("Admin", "People"), for quick search. */
export type NavLink = NavItem & { trail: string[] };

type Gated = NavItem & { capability: Capability };

/**
 * The Admin overview and every admin item except Time off, No-shows and Audit log are in the
 * (admin-only) route group, whose layout calls requireAdmin(). Each of those items uses a
 * capability that only admins hold, so they show exactly for admins. Time off
 * (time_off.read_all), No-shows (bookings.read_all) and Audit log (audit.read) are open to
 * managers, read-only.
 * tests/unit/nav.test.ts checks the result for every role.
 */
const ADMIN_OVERVIEW: Gated = { id: "admin", label: "Admin", href: "/admin", icon: "admin", exact: true, capability: "users.manage" };

const ADMIN_GROUPS: { label: string; items: Gated[] }[] = [
  {
    label: "People",
    items: [
      { id: "admin.users", label: "Users", href: "/admin/users", icon: "users", capability: "users.manage" },
      { id: "admin.timeOff", label: "Time off", href: "/admin/time-off", icon: "timeOff", capability: "time_off.read_all" },
      // The no-show report (spec 6.6). Reuses an existing icon: icons.tsx draws each NavIconName.
      { id: "admin.noShows", label: "No-shows", href: "/admin/no-shows", icon: "errors", capability: "bookings.read_all" },
    ],
  },
  {
    label: "Booking flow",
    items: [
      { id: "admin.homeRouting", label: "Home page routing", href: "/admin/home-routing", icon: "homeRouting", capability: "pages.manage_all" },
      {
        id: "admin.leadRouting",
        label: "Lead routing (ISO)",
        href: "/admin/salesforce/lead-routing",
        icon: "leadRouting",
        capability: "salesforce.manage",
        // Bulk settings and a page's Salesforce settings are opened from Lead routing.
        also: ["/admin/salesforce/bulk", "/admin/event-types"],
      },
      { id: "admin.import", label: "Import", href: "/admin/import", icon: "import", capability: "import.manage" },
    ],
  },
  {
    label: "Connections",
    items: [
      { id: "admin.integrations", label: "Integrations", href: "/admin/integrations", icon: "integrations", capability: "integrations.manage" },
      { id: "admin.salesforceJobs", label: "Salesforce jobs", href: "/admin/salesforce/jobs", icon: "salesforceJobs", capability: "salesforce.manage" },
      // New team, a team's queue sync and its Slack settings live under /admin/teams.
      { id: "admin.sync", label: "Sync status", href: "/admin/sync", icon: "sync", capability: "teams.manage", also: ["/admin/teams"] },
      { id: "admin.webhooks", label: "Webhooks", href: "/admin/webhooks", icon: "webhooks", capability: "integrations.manage" },
    ],
  },
  {
    label: "System",
    items: [
      { id: "admin.settings", label: "Settings", href: "/admin/settings", icon: "settings", capability: "integrations.manage" },
      { id: "admin.audit", label: "Audit log", href: "/admin/audit", icon: "audit", capability: "audit.read" },
      { id: "admin.errors", label: "Errors", href: "/admin/errors", icon: "errors", capability: "errors.read" },
    ],
  },
];

function toItem(gated: Gated): NavItem {
  const item: NavItem = { id: gated.id, label: gated.label, href: gated.href, icon: gated.icon };
  if (gated.exact) item.exact = true;
  if (gated.also) item.also = gated.also;
  return item;
}

/** The sidebar sections and account links for a role. */
export function navFor(role: Role): Nav {
  const main: NavSection = {
    id: "main",
    heading: null,
    link: null,
    groups: [
      {
        label: null,
        items: [
          { id: "dashboard", label: "Dashboard", href: "/dashboard", icon: "dashboard" },
          { id: "bookings", label: "Bookings", href: "/bookings", icon: "bookings" },
          { id: "pages", label: "Booking pages", href: "/event-types", icon: "pages" },
          { id: "availability", label: "Availability", href: "/availability", icon: "availability" },
          // Admins and managers see every team; agents only the teams they belong to.
          { id: "teams", label: can(role, "pages.read_all") ? "Teams" : "My teams", href: "/teams", icon: "teams" },
        ],
      },
    ],
  };
  const sections: NavSection[] = [main];
  const groups = ADMIN_GROUPS.map((g) => ({ label: g.label, items: g.items.filter((i) => can(role, i.capability)).map(toItem) })).filter(
    (g) => g.items.length > 0,
  );
  if (can(role, ADMIN_OVERVIEW.capability)) {
    sections.push({ id: "admin", heading: null, link: toItem(ADMIN_OVERVIEW), groups });
  } else if (groups.length) {
    // Without the overview (managers), the admin items form one group under a plain heading.
    sections.push({ id: "admin", heading: "Admin", link: null, groups: [{ label: null, items: groups.flatMap((g) => g.items) }] });
  }
  const account: NavItem[] = canUseIntegrations(role)
    ? [{ id: "account.apiKeys", label: "API keys and apps", href: "/settings/integrations", icon: "key" }]
    : [];
  return { sections, account };
}

/** Every link of the nav in sidebar order, then the account links, each with its headings. */
export function navLinks(nav: Nav): NavLink[] {
  const links: NavLink[] = [];
  for (const section of nav.sections) {
    if (section.link) links.push({ ...section.link, trail: [] });
    const top = section.link?.label ?? section.heading;
    for (const group of section.groups) {
      const trail = [top, group.label].filter((s): s is string => Boolean(s));
      for (const item of group.items) links.push({ ...item, trail: [...trail] });
    }
  }
  for (const item of nav.account) links.push({ ...item, trail: ["Account"] });
  return links;
}

/** The path without a query, a fragment or a trailing slash. */
function normalize(pathname: string): string {
  const path = pathname.split(/[?#]/)[0] || "/";
  return path.length > 1 ? path.replace(/\/+$/, "") || "/" : path;
}

/** True when `path` is `prefix` or a page below it (segment boundary). */
function under(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/** How specifically `item` matches `path`: the length of its longest matching prefix, or -1. */
function matchLength(item: NavItem, path: string): number {
  if (item.exact) return path === item.href ? item.href.length : -1;
  return Math.max(-1, ...[item.href, ...(item.also ?? [])].filter((p) => under(path, p)).map((p) => p.length));
}

type Located = { section: NavSection; group: NavGroup | null; item: NavItem };

/** The sidebar item with the longest matching prefix, with its section and group. */
function locate(nav: Nav, path: string): Located | null {
  let best: Located | null = null;
  let bestLength = -1;
  for (const section of nav.sections) {
    const candidates: { group: NavGroup | null; item: NavItem }[] = [
      ...(section.link ? [{ group: null, item: section.link }] : []),
      ...section.groups.flatMap((group) => group.items.map((item) => ({ group, item }))),
    ];
    for (const candidate of candidates) {
      const length = matchLength(candidate.item, path);
      if (length > bestLength) {
        best = { section, ...candidate };
        bestLength = length;
      }
    }
  }
  return best;
}

/**
 * The sidebar item for a page: the longest path-prefix match, so /admin/salesforce/jobs selects
 * "Salesforce jobs", /admin selects "Admin" only on the overview itself, and pages without an
 * item select their parent (/bookings/<id> selects Bookings, /admin/teams/... Sync status).
 */
export function activeItem(nav: Nav, pathname: string): NavItem | null {
  return locate(nav, normalize(pathname))?.item ?? null;
}

/**
 * The top bar breadcrumb: section, group and item ("Admin / People / Users"). The item is a link
 * unless it is the page being shown. Account pages ("API keys and apps") show their own name;
 * other pages outside the navigation show nothing.
 */
export function breadcrumb(nav: Nav, pathname: string): NavCrumb[] {
  const path = normalize(pathname);
  const crumb = (item: NavItem): NavCrumb => ({ label: item.label, href: path === item.href ? null : item.href });
  const found = locate(nav, path);
  if (found) {
    const { section, group, item } = found;
    if (!group) return [crumb(item)];
    const trail: NavCrumb[] = [];
    if (section.link) trail.push(crumb(section.link));
    else if (section.heading) trail.push({ label: section.heading, href: null });
    if (group.label) trail.push({ label: group.label, href: null });
    return [...trail, crumb(item)];
  }
  const account = nav.account.find((item) => matchLength(item, path) >= 0);
  return account ? [crumb(account)] : [];
}
