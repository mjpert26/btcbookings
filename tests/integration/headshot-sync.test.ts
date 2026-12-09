import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { serviceTx, withUser, type Sql } from "@/server/db/client";
import { resetEnvCache } from "@/server/env";
import { verifySignature } from "@/server/crypto/hmac";
import { resetIntegrationSettingsCache } from "@/server/settings/integrations";
import { applyHeadshotSync, fetchSalesforceHeadshots } from "@/server/salesforce/headshots";

const SECRET = "test-n8n-signing-secret";
const URL_ = "https://api.bigthinkcapital.com/webhook/btc-scheduler/user-headshots";
const OLD = "https://abc.supabase.co/storage/v1/object/public/uploads/old.png";
const NEW = "https://abc.supabase.co/storage/v1/object/public/uploads/new.png";
const HAND = "https://abc.supabase.co/storage/v1/object/public/uploads/hand.png";

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  resetIntegrationSettingsCache();
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  resetIntegrationSettingsCache();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetEnvCache();
  resetIntegrationSettingsCache();
});

function n8nFetch(users: unknown[], seen: { url?: string; headers?: Record<string, string>; body?: string }[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), headers: init?.headers as Record<string, string>, body: String(init?.body) });
    return new Response(JSON.stringify({ users }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

async function setPhoto(id: string, url: string | null, source: string | null) {
  await sql`update app.users set photo_url = ${url}, photo_source = ${source} where id = ${id}`;
}
async function photo(id: string) {
  const [r] = await sql<{ photo_url: string | null; photo_source: string | null }[]>`select photo_url, photo_source from app.users where id = ${id}`;
  return r;
}

describe("fetchSalesforceHeadshots", () => {
  it("sends a signed request to the n8n workflow and parses the answer", async () => {
    const seen: { url?: string; headers?: Record<string, string>; body?: string }[] = [];
    const out = await fetchSalesforceHeadshots({ fetch: n8nFetch([{ email: "a@x.com", headshotPhotoUrl: NEW, userPhotoUrl: null }], seen) });
    expect(out).toEqual({ ok: true, users: [{ email: "a@x.com", headshotPhotoUrl: NEW, userPhotoUrl: null }] });
    expect(seen[0].url).toBe(URL_);
    const h = seen[0].headers!;
    expect(verifySignature(SECRET, seen[0].body!, h["x-btc-timestamp"], h["x-btc-signature"])).toEqual({ ok: true });
  });

  it("reports failures without values", async () => {
    const bad = (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch;
    expect(await fetchSalesforceHeadshots({ fetch: bad })).toEqual({ ok: false, reason: "n8n returned HTTP 500" });
    const wrong = (async () => new Response(JSON.stringify({ records: [] }), { status: 200 })) as unknown as typeof fetch;
    expect(await fetchSalesforceHeadshots({ fetch: wrong })).toMatchObject({ ok: false });
  });
});

describe("applyHeadshotSync", () => {
  it("updates changed photos, respects manual photos, never clears, and audits the run", async () => {
    const changed = await makeUser(sql, { email: "changed@bigthinkcapital.com" });
    const same = await makeUser(sql, { email: "same@bigthinkcapital.com" });
    const manual = await makeUser(sql, { email: "manual@bigthinkcapital.com" });
    const keep = await makeUser(sql, { email: "keep@bigthinkcapital.com" });
    const fresh = await makeUser(sql, { email: "Fresh@BigThinkCapital.com" });
    await setPhoto(changed.id, OLD, "salesforce");
    await setPhoto(same.id, NEW, "salesforce");
    await setPhoto(manual.id, HAND, "manual");
    await setPhoto(keep.id, OLD, "salesforce");

    const fetched = await fetchSalesforceHeadshots({
      fetch: n8nFetch([
        { email: "changed@bigthinkcapital.com", headshotPhotoUrl: NEW, userPhotoUrl: null },
        { email: "same@bigthinkcapital.com", headshotPhotoUrl: null, userPhotoUrl: NEW },
        { email: "manual@bigthinkcapital.com", headshotPhotoUrl: NEW, userPhotoUrl: null },
        { email: "keep@bigthinkcapital.com", headshotPhotoUrl: "https://bigthink.my.salesforce.com/profilephoto/005/F", userPhotoUrl: "https://www.bigthinkcapital.com/wp-content/x.jpg" },
        { email: "fresh@bigthinkcapital.com", headshotPhotoUrl: `https://www.bigthinkcapital.com/_next/image?url=${encodeURIComponent(NEW)}&w=384&q=75`, userPhotoUrl: null },
        { email: "nobody@bigthinkcapital.com", headshotPhotoUrl: NEW, userPhotoUrl: null },
      ]),
    });
    if (!fetched.ok) throw new Error(fetched.reason);
    const summary = await serviceTx((tx) => applyHeadshotSync(tx, fetched.users, null));

    expect(summary).toEqual({ sfUsers: 6, updated: 2, unchanged: 1, skipped: 2, skippedManual: 1, skippedNoPhoto: 1, unmatched: 1 });
    expect(await photo(changed.id)).toEqual({ photo_url: NEW, photo_source: "salesforce" });
    expect(await photo(same.id)).toEqual({ photo_url: NEW, photo_source: "salesforce" });
    expect(await photo(manual.id)).toEqual({ photo_url: HAND, photo_source: "manual" });
    expect(await photo(keep.id)).toEqual({ photo_url: OLD, photo_source: "salesforce" });
    expect(await photo(fresh.id)).toEqual({ photo_url: NEW, photo_source: "salesforce" });

    const audit = await sql<{ actor_user_id: string | null; entity_type: string; via: string; after: Record<string, unknown> }[]>`
      select actor_user_id, entity_type, via, after from app.audit_log where action = 'user.headshot_sync'
    `;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_user_id: null, entity_type: "user", via: "system" });
    expect(audit[0].after).toMatchObject({ updated: 2, unchanged: 1, skipped: 2 });
    expect(audit[0].after.changes).toEqual(
      expect.arrayContaining([
        { userId: changed.id, before: OLD, after: NEW },
        { userId: fresh.id, before: null, after: NEW },
      ]),
    );
    expect(JSON.stringify(audit[0].after)).not.toContain("@bigthinkcapital.com");

    // A second run changes nothing and still writes its entry.
    const again = await serviceTx((tx) => applyHeadshotSync(tx, fetched.users, null));
    expect(again).toMatchObject({ updated: 0, unchanged: 3 });
    const [{ n }] = await sql<{ n: number }[]>`select count(*)::int as n from app.audit_log where action = 'user.headshot_sync'`;
    expect(n).toBe(2);
  });

  it("runs under an admin's row-level security and records the admin", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const target = await makeUser(sql, { email: "target@bigthinkcapital.com" });
    const summary = await withUser(admin.id, (tx) =>
      applyHeadshotSync(tx, [{ email: "target@bigthinkcapital.com", headshotPhotoUrl: NEW, userPhotoUrl: null }], admin.id),
    );
    expect(summary.updated).toBe(1);
    expect(await photo(target.id)).toEqual({ photo_url: NEW, photo_source: "salesforce" });
    const [a] = await sql<{ actor_user_id: string; via: string }[]>`select actor_user_id, via from app.audit_log where action = 'user.headshot_sync'`;
    expect(a).toEqual({ actor_user_id: admin.id, via: "web" });
  });

  it("changes no other user's photo for a non-admin session", async () => {
    const agent = await makeUser(sql);
    const target = await makeUser(sql, { email: "other@bigthinkcapital.com" });
    await setPhoto(target.id, OLD, "salesforce");
    const summary = await withUser(agent.id, (tx) =>
      applyHeadshotSync(tx, [{ email: "other@bigthinkcapital.com", headshotPhotoUrl: NEW, userPhotoUrl: null }], agent.id),
    );
    expect(summary.updated).toBe(0);
    expect(await photo(target.id)).toEqual({ photo_url: OLD, photo_source: "salesforce" });
  });
});
