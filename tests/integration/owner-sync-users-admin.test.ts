import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";

/** Admin > Users, More actions, "Salesforce user…" (spec 3.2): the action and the page. */

// The real session code runs against the test database; only the request is stood in.
const req = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-forwarded-for": "203.0.113.9" }),
  cookies: async () => ({
    get: (name: string) => (req.token && name === "btc_session" ? { name, value: req.token } : undefined),
    set: () => undefined,
    delete: () => undefined,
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
  usePathname: () => "/admin/users",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined, replace: () => undefined }),
  useSearchParams: () => new URLSearchParams(),
}));

const { setSalesforceUserLinkAction } = await import("@/app/(app)/admin/_actions/users");
const { renderToStaticMarkup } = await import("react-dom/server");
const { default: UsersPage } = await import("@/app/(app)/admin/(admin-only)/users/page");

const IDLE = { status: "idle" } as never;
const SF_USER = "005Vy00000TpHNtIAN";

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  req.token = undefined;
});

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
}

async function signIn(userId: string): Promise<void> {
  const token = `test-session-${userId}`;
  await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, now() + interval '1 day')`;
  req.token = token;
}

async function link(userId: string): Promise<string | null> {
  const [r] = await sql<{ sf_user_id: string }[]>`select sf_user_id from app.salesforce_user_links where user_id = ${userId}`;
  return r?.sf_user_id ?? null;
}

describe("setSalesforceUserLinkAction", () => {
  it("sets and clears the override for an admin", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const rep = await makeUser(sql, { name: "Rita Rep" });
    await signIn(admin.id);

    expect(await setSalesforceUserLinkAction(IDLE, form({ userId: rep.id, sfUserId: SF_USER.slice(0, 15), intent: "save" }))).toMatchObject({
      status: "success",
      message: `Rita Rep now uses Salesforce user ${SF_USER}.`,
    });
    expect(await link(rep.id)).toBe(SF_USER);
    const [audit] = await sql<{ ip_hash: string | null }[]>`select ip_hash from app.audit_log where action = 'user.salesforce_link'`;
    expect(audit.ip_hash).toBeTruthy();

    expect(await setSalesforceUserLinkAction(IDLE, form({ userId: rep.id, sfUserId: SF_USER, intent: "save" }))).toMatchObject({
      status: "success",
      message: `Rita Rep already uses Salesforce user ${SF_USER}.`,
    });
    expect(await setSalesforceUserLinkAction(IDLE, form({ userId: rep.id, sfUserId: "", intent: "clear" }))).toMatchObject({
      status: "success",
      message: "Rita Rep's Salesforce user override is cleared. BTC Scheduler finds their Salesforce user by email.",
    });
    expect(await link(rep.id)).toBeNull();
  });

  it("explains an invalid or missing Id on the field", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const rep = await makeUser(sql);
    await signIn(admin.id);
    expect(await setSalesforceUserLinkAction(IDLE, form({ userId: rep.id, sfUserId: "00Q5e00000AbCdEEAV", intent: "save" }))).toMatchObject({
      status: "error",
      fieldErrors: { sfUserId: "Use a Salesforce User Id that starts with 005 (15 or 18 characters)." },
    });
    expect(await setSalesforceUserLinkAction(IDLE, form({ userId: rep.id, sfUserId: "  ", intent: "save" }))).toMatchObject({
      status: "error",
      fieldErrors: { sfUserId: "Enter the Salesforce User Id, or clear the override." },
    });
    expect(await setSalesforceUserLinkAction(IDLE, form({ userId: "nope", sfUserId: SF_USER, intent: "save" }))).toMatchObject({ status: "error" });
    expect(await link(rep.id)).toBeNull();
  });

  it("is refused for anyone but an admin", async () => {
    const manager = await makeUser(sql, { role: "manager" });
    const rep = await makeUser(sql);
    await signIn(manager.id);
    await expect(setSalesforceUserLinkAction(IDLE, form({ userId: rep.id, sfUserId: SF_USER, intent: "save" }))).rejects.toThrow(
      "redirect:/dashboard?error=forbidden",
    );
    await signIn(rep.id);
    await expect(setSalesforceUserLinkAction(IDLE, form({ userId: rep.id, sfUserId: SF_USER, intent: "save" }))).rejects.toThrow(
      "redirect:/dashboard?error=forbidden",
    );
    expect(await link(rep.id)).toBeNull();
  });
});

describe("Admin > Users page", () => {
  it("marks users with an override and offers the dialog", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const linked = await makeUser(sql, { name: "Linked Rep" });
    await makeUser(sql, { name: "Plain Rep" });
    await sql`insert into app.salesforce_user_links (user_id, sf_user_id, set_by) values (${linked.id}, ${SF_USER}, ${admin.id})`;
    await signIn(admin.id);
    const html = renderToStaticMarkup(await UsersPage({ searchParams: Promise.resolve({}) }));
    expect(html.match(/Salesforce user set/g)).toHaveLength(1);
    expect(html).toContain(`title="Salesforce user ${SF_USER}"`);
  });
});
