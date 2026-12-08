import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";
import type { SessionUser } from "@/server/auth/session";

/**
 * Admin > Webhooks and the no-show events (spec 10, A25): the rep no-show events can only be
 * subscribed by endpoints for all booking pages, and the form leaves the four new events
 * unchecked, since endpoints should not take them until the rollback window closes.
 */

const jar = vi.hoisted(() => ({ values: new Map<string, string>() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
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
}));

const { prerender } = await import("react-dom/static");
const { createWebhook, updateWebhook, WebhookError } = await import("@/server/webhooks/admin");
const { loadActiveUser } = await import("@/server/auth/session");
const { default: AdminWebhooksPage } = await import("@/app/(app)/admin/(admin-only)/webhooks/page");

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  jar.values.clear();
});

const REFUSAL = "Rep no-show events can only be sent to endpoints for all booking pages.";

async function setup() {
  const admin: SessionUser = (await loadActiveUser(sql, (await makeUser(sql, { role: "admin" })).id))!;
  const [team] = await sql<{ id: string }[]>`insert into app.teams (name, slug) values ('Acme', 'acme') returning id`;
  return { admin, teamId: team.id };
}

const endpoints = () => sql<{ events: string[]; team_id: string | null }[]>`select events, team_id from app.webhook_endpoints order by created_at`;
const audits = () => sql<{ action: string }[]>`select action from app.audit_log order by created_at`;

describe("rep no-show events on team-limited endpoints", () => {
  it("are refused when creating an endpoint limited to a team, and nothing is written", async () => {
    const { admin, teamId } = await setup();
    for (const events of [["booking.rep_no_show"], ["booking.created", "booking.rep_no_show_cleared"]] as const) {
      const err = await createWebhook(admin, { url: "https://hooks.example.com/a", events: [...events], teamId }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(WebhookError);
      expect((err as Error).message).toBe(REFUSAL);
    }
    expect(await endpoints()).toEqual([]);
    expect(await audits()).toEqual([]);
  });

  it("are accepted for endpoints for all pages; merchant no-show events for any endpoint", async () => {
    const { admin, teamId } = await setup();
    await createWebhook(admin, { url: "https://hooks.example.com/a", events: ["booking.rep_no_show", "booking.rep_no_show_cleared"] });
    await createWebhook(admin, { url: "https://hooks.example.com/b", events: ["booking.no_show", "booking.no_show_removed"], teamId });
    expect(await endpoints()).toEqual([
      { events: ["booking.rep_no_show", "booking.rep_no_show_cleared"], team_id: null },
      { events: ["booking.no_show", "booking.no_show_removed"], team_id: teamId },
    ]);
  });

  it("are refused when an update would put them on an endpoint limited to a team", async () => {
    const { admin, teamId } = await setup();
    const scoped = await createWebhook(admin, { url: "https://hooks.example.com/a", events: ["booking.no_show"], teamId });
    const all = await createWebhook(admin, { url: "https://hooks.example.com/b", events: ["booking.rep_no_show"] });
    await expect(updateWebhook(admin, scoped.id, { url: "https://hooks.example.com/a", events: ["booking.no_show", "booking.rep_no_show"], teamId, enabled: true })).rejects.toThrow(REFUSAL);
    await expect(updateWebhook(admin, all.id, { url: "https://hooks.example.com/b", events: ["booking.rep_no_show"], teamId, enabled: true })).rejects.toThrow(REFUSAL);
    expect(await endpoints()).toEqual([
      { events: ["booking.no_show"], team_id: teamId },
      { events: ["booking.rep_no_show"], team_id: null },
    ]);
    expect((await audits()).map((a) => a.action)).toEqual(["webhook.create", "webhook.create"]);
  });
});

describe("Add a webhook form", () => {
  it("checks the four booking events by default and leaves the no-show events unchecked", async () => {
    const { admin } = await setup();
    const token = `session-${admin.id}`;
    await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${admin.id}, now() + interval '1 day')`;
    jar.values.set("btc_session", token);
    const { prelude } = await prerender(await AdminWebhooksPage());
    const html = await new Response(prelude).text();
    const box = (event: string) => html.match(new RegExp(`<input[^>]*value="${event.replace(".", "\\.")}"[^>]*>`))?.[0] ?? "";
    for (const e of ["booking.created", "booking.rescheduled", "booking.cancelled", "booking.reassigned"]) expect(box(e), e).toContain('checked=""');
    for (const e of ["booking.no_show", "booking.no_show_removed", "booking.rep_no_show", "booking.rep_no_show_cleared"]) {
      expect(box(e), e).not.toBe("");
      expect(box(e), e).not.toContain("checked");
    }
    expect(html).toContain(REFUSAL);
  });
});
