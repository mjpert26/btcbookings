import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeIndividualEventType } from "../helpers/booking-fixtures";
import { withUser, type Sql } from "@/server/db/client";

/**
 * Migrations 20261209120500_sf_jobs.sql and 20261209120600_api_idempotency_keys.sql: the
 * app.sf_jobs view, the circuit breaker table and the idempotency key table, and row-level
 * security on every new table.
 */

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
});

describe("app.sf_jobs", () => {
  it("lists the five lane kinds to admins only", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const manager = await makeUser(sql, { role: "manager" });
    const host = await makeUser(sql);
    const et = await makeIndividualEventType(sql, host.id);
    const b = await makeBooking(sql, { eventTypeId: et, hosts: [{ userId: host.id }], start: new Date(Date.now() + 86_400_000), end: new Date(Date.now() + 88_200_000) });
    for (const kind of ["sf_lead_create", "sf_lead_owner_sync", "rep_no_show_check", "rep_no_show_followup", "sf_rep_no_show_task", "email_send"]) {
      await sql`insert into app.jobs (kind, payload, booking_id, idempotency_key) values (${kind}, ${sql.json({ bookingId: b })}, ${b}, ${randomUUID()})`;
    }
    const kinds = (await withUser(admin.id, (tx) => tx<{ kind: string }[]>`select kind from app.sf_jobs order by kind`)).map((r) => r.kind);
    expect(kinds).toEqual(["rep_no_show_check", "rep_no_show_followup", "sf_lead_create", "sf_lead_owner_sync", "sf_rep_no_show_task"]);
    expect(await withUser(manager.id, (tx) => tx`select id from app.sf_jobs`)).toHaveLength(0);
  });
});

describe("api_idempotency_keys and circuit_breakers", () => {
  const key = () => `api_${"a".repeat(63)}${Math.floor(Math.random() * 10)}`;

  it("lets admins insert and read idempotency keys, and nobody else", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const manager = await makeUser(sql, { role: "manager" });
    const k = key();
    await withUser(admin.id, (tx) => tx`insert into app.api_idempotency_keys (key, kind, request_hash) values (${k}, 'time_off.create', ${"b".repeat(64)})`);
    expect(await withUser(admin.id, (tx) => tx`select key from app.api_idempotency_keys`)).toHaveLength(1);
    expect(await withUser(manager.id, (tx) => tx`select key from app.api_idempotency_keys`)).toHaveLength(0);
    await expect(
      withUser(manager.id, (tx) => tx`insert into app.api_idempotency_keys (key, kind, request_hash) values (${key()}, 'time_off.create', ${"b".repeat(64)})`),
    ).rejects.toThrow(/row-level security/);
    await expect(
      withUser(admin.id, (tx) => tx`update app.api_idempotency_keys set resource_id = ${randomUUID()}`),
    ).rejects.toThrow(/permission denied/);
    await expect(sql`insert into app.api_idempotency_keys (key, kind, request_hash) values ('my-key', 'x', ${"b".repeat(64)})`).rejects.toThrow(/key_check/);
  });

  it("never exposes circuit breakers to app_user", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    await sql`insert into app.circuit_breakers (name, consecutive_failures) values ('n8n_lead_actions', 2)`;
    await expect(withUser(admin.id, (tx) => tx`select * from app.circuit_breakers`)).rejects.toThrow(/permission denied/);
    await expect(sql`insert into app.circuit_breakers (name) values ('n8n_other')`).rejects.toThrow(/circuit_breakers_name_check/);
  });

  it("enables row-level security on every new table", async () => {
    const rows = await sql<{ relname: string; relrowsecurity: boolean }[]>`
      select relname, relrowsecurity from pg_class
      where relnamespace = 'app'::regnamespace
        and relname in ('booking_no_shows', 'rep_no_show_checks', 'salesforce_user_links', 'api_idempotency_keys', 'circuit_breakers')
      order by relname
    `;
    expect(rows).toEqual(
      ["api_idempotency_keys", "booking_no_shows", "circuit_breakers", "rep_no_show_checks", "salesforce_user_links"].map((relname) => ({ relname, relrowsecurity: true })),
    );
  });
});
