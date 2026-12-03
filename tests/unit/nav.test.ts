import { describe, expect, it } from "vitest";
import { navFor, navLinks, type Nav } from "@/lib/nav";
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
          ["People", "Users", "Time off"],
          ["Booking flow", "Home page routing", "Lead routing (ISO)", "Import"],
          ["Connections", "Integrations", "Salesforce jobs", "Sync status", "Webhooks"],
          ["System", "Settings", "Audit log", "Errors"],
        ],
      },
    ]);
  });

  it("gives managers Time off and Audit log under a plain Admin heading", () => {
    expect(shape(navFor("manager"))).toEqual([
      { heading: null, link: null, groups: [[null, ...MAIN, "Teams"]] },
      { heading: "Admin", link: null, groups: [[null, "Time off", "Audit log"]] },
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
    expect(navLinks(navFor("manager")).slice(-2).map((l) => [l.label, l.trail])).toEqual([
      ["Time off", ["Admin"]],
      ["Audit log", ["Admin"]],
    ]);
  });
});
