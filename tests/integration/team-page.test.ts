import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";

/*
 * The team page (/teams/[id]) rendered for a signed-in user: the team's booking pages with their
 * public paths, and the roster table. The real session and RLS code runs against the test
 * database; only the request is stood in.
 */

const jar = vi.hoisted(() => ({ values: new Map<string, string>() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "user-agent": "vitest-browser", "x-forwarded-for": "203.0.113.9" }),
  cookies: async () => ({
    get: (name: string) => (jar.values.has(name) ? { name, value: jar.values.get(name)! } : undefined),
    set: (name: string, value: string) => void jar.values.set(name, value),
    delete: (arg: string | { name: string }) => void jar.values.delete(typeof arg === "string" ? arg : arg.name),
  }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
  notFound: () => {
    throw new Error("not found");
  },
}));

const { renderToStaticMarkup } = await import("react-dom/server");
const { default: TeamPage } = await import("@/app/(app)/teams/[id]/page");

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb(10);
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  jar.values.clear();
});

async function renderAs(userId: string, teamId: string): Promise<string> {
  const token = `session-${userId}-${Math.random().toString(36).slice(2)}`;
  await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, now() + interval '1 day')`;
  jar.values.set("btc_session", token);
  return renderToStaticMarkup(await TeamPage({ params: Promise.resolve({ id: teamId }), searchParams: Promise.resolve({}) }));
}

describe("Team page", () => {
  it("shows each team booking page's public path, with /es for the Spanish variant", async () => {
    const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
    const ana = await makeHost(sql, { name: "Ana Lopez", slug: "ana-lopez" });
    const team = await makeTeam(sql, [ana.id], { name: "Funding Advisors", slug: "funding-advisors" });
    const english = await makeEvent(sql, { teamId: team.id }, { slug: "consultation", name: "Funding consultation" });
    await makeEvent(sql, { teamId: team.id }, { slug: "consultation", name: "Consulta de financiamiento", language: "es", parentId: english.id });

    for (const who of [admin.id, ana.id]) {
      jar.values.clear();
      const html = await renderAs(who, team.id);
      expect(html).toContain(">/t/funding-advisors/consultation<");
      expect(html).toContain(">/t/funding-advisors/consultation/es<");
    }
  });

  it("keeps the roster's row actions in view while the table scrolls", async () => {
    const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
    const ana = await makeHost(sql, { name: "Ana Lopez", slug: "ana-lopez" });
    const team = await makeTeam(sql, [ana.id], { name: "Funding Advisors", slug: "funding-advisors" });
    const html = await renderAs(admin.id, team.id);
    const roster = html.slice(html.lastIndexOf("<div", html.indexOf("<caption")), html.indexOf("<caption"));
    expect(html).toContain(">Team members</caption>");
    expect(roster).toContain("btc-sticky-actions");
  });
});
