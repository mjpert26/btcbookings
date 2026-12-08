import { describe, expect, it } from "vitest";
import { activeItem, breadcrumb, navFor, navLinks, type Nav } from "@/lib/nav";
import { ROLES } from "@/lib/permissions";

/** Each section as { heading, link, groups: [[group label, ...item labels]] }. */
const shape = (nav: Nav) =>
  nav.sections.map((s) => ({
    heading: s.heading,
    link: s.link?.label ?? null,
    groups: s.groups.map((g) => [g.label, ...g.items.map((i) => i.label)]),
  }));

const MAIN = ["Dashboard", "Bookings", "Booking pages", "Availability"];

describe("navFor", () => {
  it("gives admins the main items, the Admin overview link and four labelled groups", () => {
    expect(shape(navFor("admin"))).toEqual([
      { heading: null, link: null, groups: [[null, ...MAIN, "Teams"]] },
      {
        heading: null,
        link: "Admin",
        groups: [
          ["People", "Users", "Time off", "No-shows"],
          ["Booking flow", "Home page routing", "Lead routing (ISO)", "Import"],
          ["Connections", "Integrations", "Salesforce jobs", "Sync status", "Webhooks"],
          ["System", "Settings", "Audit log", "Errors"],
        ],
      },
    ]);
  });

  it("gives managers Time off, No-shows and Audit log under a plain Admin heading", () => {
    expect(shape(navFor("manager"))).toEqual([
      { heading: null, link: null, groups: [[null, ...MAIN, "Teams"]] },
      { heading: "Admin", link: null, groups: [[null, "Time off", "No-shows", "Audit log"]] },
    ]);
  });

  it("gives agents the main items only, with My teams", () => {
    expect(shape(navFor("user"))).toEqual([{ heading: null, link: null, groups: [[null, ...MAIN, "My teams"]] }]);
  });

  it("links every item to its page", () => {
    const hrefs = Object.fromEntries(navLinks(navFor("admin")).map((l) => [l.label, l.href]));
    expect(hrefs).toEqual({
      Dashboard: "/dashboard",
      Bookings: "/bookings",
      "Booking pages": "/event-types",
      Availability: "/availability",
      Teams: "/teams",
      Admin: "/admin",
      Users: "/admin/users",
      "Time off": "/admin/time-off",
      "No-shows": "/admin/no-shows",
      "Home page routing": "/admin/home-routing",
      "Lead routing (ISO)": "/admin/salesforce/lead-routing",
      Import: "/admin/import",
      Integrations: "/admin/integrations",
      "Salesforce jobs": "/admin/salesforce/jobs",
      "Sync status": "/admin/sync",
      Webhooks: "/admin/webhooks",
      Settings: "/admin/settings",
      "Audit log": "/admin/audit",
      Errors: "/admin/errors",
      "API keys and apps": "/settings/integrations",
    });
  });

  it("offers API keys and apps in the account menu to admins only", () => {
    expect(navFor("admin").account.map((i) => [i.id, i.label, i.href, i.icon])).toEqual([
      ["account.apiKeys", "API keys and apps", "/settings/integrations", "key"],
    ]);
    expect(navFor("manager").account).toEqual([]);
    expect(navFor("user").account).toEqual([]);
  });

  it("never puts Settings > Integrations in the sidebar; Integrations there is Admin > Integrations", () => {
    for (const role of ROLES) {
      const sidebar = navFor(role).sections.flatMap((s) => [...(s.link ? [s.link] : []), ...s.groups.flatMap((g) => g.items)]);
      expect(sidebar.map((i) => i.href)).not.toContain("/settings/integrations");
      expect(sidebar.filter((i) => i.label === "Integrations").map((i) => i.href)).toEqual(role === "admin" ? ["/admin/integrations"] : []);
    }
  });

  it("uses unique ids and gives every item an icon", () => {
    for (const role of ROLES) {
      const links = navLinks(navFor(role));
      expect(new Set(links.map((l) => l.id)).size).toBe(links.length);
      for (const l of links) expect(l.icon, l.id).toMatch(/^[a-zA-Z]+$/);
    }
  });
});

describe("navLinks", () => {
  it("lists every link in sidebar order with the headings above it, then the account links", () => {
    const admin = navLinks(navFor("admin")).map((l) => [l.label, l.trail.join(" / ")]);
    expect(admin.slice(0, 7)).toEqual([
      ["Dashboard", ""],
      ["Bookings", ""],
      ["Booking pages", ""],
      ["Availability", ""],
      ["Teams", ""],
      ["Admin", ""],
      ["Users", "Admin / People"],
    ]);
    expect(admin.at(-2)).toEqual(["Errors", "Admin / System"]);
    expect(admin.at(-1)).toEqual(["API keys and apps", "Account"]);
    expect(navLinks(navFor("manager")).slice(-3).map((l) => [l.label, l.trail])).toEqual([
      ["Time off", ["Admin"]],
      ["No-shows", ["Admin"]],
      ["Audit log", ["Admin"]],
    ]);
  });
});

describe("activeItem", () => {
  const admin = navFor("admin");

  it.each([
    ["/dashboard", "dashboard"],
    ["/bookings", "bookings"],
    ["/bookings/b1000000-0000-4000-8000-000000000001", "bookings"],
    ["/event-types/new", "pages"],
    ["/event-types/e1/variants", "pages"],
    ["/teams/aaaa/branding", "teams"],
    ["/availability/", "availability"],
    ["/admin", "admin"],
    ["/admin/", "admin"],
    ["/admin/users", "admin.users"],
    ["/admin/time-off", "admin.timeOff"],
    ["/admin/no-shows", "admin.noShows"],
    ["/admin/salesforce/jobs", "admin.salesforceJobs"],
    ["/admin/salesforce/lead-routing", "admin.leadRouting"],
    ["/admin/salesforce/bulk", "admin.leadRouting"],
    ["/admin/event-types/e1/salesforce", "admin.leadRouting"],
    ["/admin/teams/new", "admin.sync"],
    ["/admin/teams/aaaa/sync", "admin.sync"],
    ["/admin/teams/aaaa/slack", "admin.sync"],
  ])("selects the item for %s", (path, id) => {
    expect(activeItem(admin, path)?.id).toBe(id);
  });

  it("selects nothing outside the sidebar, and the overview only on itself", () => {
    for (const path of ["/", "/settings/integrations", "/administrator", "/bookingsx", "/admin/no-such-page"]) {
      expect(activeItem(admin, path), path).toBeNull();
    }
  });

  it("matches only what the role can see", () => {
    const manager = navFor("manager");
    expect(activeItem(manager, "/admin/time-off")?.id).toBe("admin.timeOff");
    expect(activeItem(manager, "/admin/audit")?.id).toBe("admin.audit");
    expect(activeItem(manager, "/admin/no-shows")?.id).toBe("admin.noShows");
    expect(activeItem(navFor("user"), "/admin/no-shows")).toBeNull();
    expect(activeItem(manager, "/admin")).toBeNull();
    expect(activeItem(navFor("user"), "/admin/users")).toBeNull();
    expect(activeItem(navFor("user"), "/teams")?.label).toBe("My teams");
  });
});

describe("breadcrumb", () => {
  it("names the section, the group and the item on admin pages", () => {
    expect(breadcrumb(navFor("admin"), "/admin/users")).toEqual([
      { label: "Admin", href: "/admin" },
      { label: "People", href: null },
      { label: "Users", href: null },
    ]);
  });

  it("links the item from the pages below it", () => {
    expect(breadcrumb(navFor("admin"), "/admin/teams/aaaa/sync")).toEqual([
      { label: "Admin", href: "/admin" },
      { label: "Connections", href: null },
      { label: "Sync status", href: "/admin/sync" },
    ]);
    expect(breadcrumb(navFor("user"), "/bookings/b1")).toEqual([{ label: "Bookings", href: "/bookings" }]);
  });

  it("shows the overview and main items alone", () => {
    expect(breadcrumb(navFor("admin"), "/admin")).toEqual([{ label: "Admin", href: null }]);
    expect(breadcrumb(navFor("user"), "/dashboard")).toEqual([{ label: "Dashboard", href: null }]);
  });

  it("uses the plain Admin heading for managers", () => {
    expect(breadcrumb(navFor("manager"), "/admin/audit")).toEqual([
      { label: "Admin", href: null },
      { label: "Audit log", href: null },
    ]);
    expect(breadcrumb(navFor("manager"), "/admin/no-shows")).toEqual([
      { label: "Admin", href: null },
      { label: "No-shows", href: null },
    ]);
  });

  it("puts the no-show report under Admin / People for admins", () => {
    expect(breadcrumb(navFor("admin"), "/admin/no-shows")).toEqual([
      { label: "Admin", href: "/admin" },
      { label: "People", href: null },
      { label: "No-shows", href: null },
    ]);
  });

  it("names the account pages the role can open, and nothing else", () => {
    expect(breadcrumb(navFor("admin"), "/settings/integrations")).toEqual([{ label: "API keys and apps", href: null }]);
    expect(breadcrumb(navFor("user"), "/settings/integrations")).toEqual([]);
    expect(breadcrumb(navFor("admin"), "/")).toEqual([]);
  });
});
