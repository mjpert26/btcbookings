import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking } from "../helpers/booking-fixtures";
import {
  changeOwnerAnswer,
  fakeN8n,
  jobState,
  LEAD,
  NEW_OWNER_SF,
  OLD_OWNER_SF,
  ownerAuditEntries,
  ownerSyncBooking,
  ownerSyncJob,
  ownerSyncSwitch,
  runJob,
  swapPrimary,
} from "../helpers/owner-sync-fixtures";
import type { Sql } from "@/server/db/client";
import { verifySignature } from "@/server/crypto/hmac";
import { resetIntegrationSettingsCache } from "@/server/settings/integrations";
import { createOwnerSyncHandlers } from "@/server/salesforce/owner-sync";
import { breakerStates } from "@/server/salesforce/circuit-breaker";
import { runSalesforceLane } from "@/server/salesforce/lane";
import { leadActionRequestSchema } from "@/server/salesforce/lead-actions";

/**
 * sf_lead_owner_sync and n8n (spec 3.3 steps 8 to 10, 3.5, 8.3): the change_owner request, the
 * outcomes, retries and the level-triggered ordering. n8n is a fake; nothing leaves the machine.
 */

const SECRET = "test-n8n-signing-secret";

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
  await ownerSyncSwitch(sql, "on");
});

/** A booking first hosted by A, then swapped to B: the owner sync job of that swap. */
async function swappedBooking() {
  const f = await ownerSyncBooking(sql);
  const b = await makeUser(sql);
  await swapPrimary(sql, f.bookingId, b.id);
  const requestId = randomUUID();
  const jobId = await ownerSyncJob(sql, f.bookingId, { requestId });
  return { ...f, a: f.host, b, requestId, jobId };
}

describe("change_owner request", () => {
  it("syncs the Lead to the new primary host and records the outcome", async () => {
    const s = await swappedBooking();
    const n8n = fakeN8n(() => ({ body: changeOwnerAnswer() }));
    expect(await runJob(sql, createOwnerSyncHandlers({ sql, fetch: n8n.fetch }), s.jobId)).toBe("succeeded");

    expect(n8n.calls).toHaveLength(1);
    const call = n8n.calls[0];
    expect(call.url).toBe("https://api.bigthinkcapital.com/webhook/btc-scheduler/lead-action");
    expect(call.headers["idempotency-key"]).toBe(`${s.bookingId}:sf_owner:${s.requestId}`);
    expect(verifySignature(SECRET, call.raw, call.headers["x-btc-timestamp"], call.headers["x-btc-signature"])).toEqual({ ok: true });
    const [booking] = await sql<{ start_at: Date; end_at: Date }[]>`select start_at, end_at from app.bookings where id = ${s.bookingId}`;
    expect(call.body).toEqual({
      source: "btc-scheduler",
      contract: 1,
      action: "change_owner",
      idempotencyKey: `${s.bookingId}:sf_owner:${s.requestId}`,
      bookingId: s.bookingId,
      leadId: LEAD,
      newOwner: { email: s.b.email, sfUserId: null },
      acceptableOwners: [
        { email: s.b.email, sfUserId: null },
        { email: s.a.email, sfUserId: null },
      ],
      moveMeetingTask: true,
      overrideOwnerGuard: false,
      meeting: {
        startUtc: booking.start_at.toISOString().replace(/\.\d{3}Z$/, "Z"),
        endUtc: booking.end_at.toISOString().replace(/\.\d{3}Z$/, "Z"),
      },
    });
    expect(leadActionRequestSchema.safeParse(call.body).success).toBe(true);

    const job = await jobState(sql, s.jobId);
    expect(job.status).toBe("succeeded");
    expect(job.result).toEqual({
      trigger: "swap",
      requestId: s.requestId,
      status: "updated",
      reason: null,
      targetUserId: s.b.id,
      ownerApplied: true,
      taskMoved: 1,
      previousOwnerId: OLD_OWNER_SF,
      ownerId: NEW_OWNER_SF,
      overrideOwnerGuard: false,
      replayed: false,
      problems: [],
    });
    // The booking history (hosts and team admins read it) carries no Salesforce Ids.
    const audit = await ownerAuditEntries(sql, s.bookingId);
    expect(audit).toEqual([
      { actor_user_id: null, via: "system", after: { jobId: s.jobId, trigger: "swap", status: "updated", reason: null, ownerApplied: true, taskMoved: 1 } },
    ]);
  });

  it("keeps emails and secrets out of the attempt log", async () => {
    const s = await swappedBooking();
    const n8n = fakeN8n(() => ({ body: changeOwnerAnswer() }));
    await runJob(sql, createOwnerSyncHandlers({ sql, fetch: n8n.fetch }), s.jobId);
    const attempts = await sql<{ request_summary: Record<string, unknown>; response_code: number; error: string | null }[]>`
      select request_summary, response_code, error from app.job_attempts where job_id = ${s.jobId}
    `;
    expect(attempts).toHaveLength(1);
    expect(attempts[0].response_code).toBe(200);
    expect(attempts[0].request_summary).toMatchObject({ method: "POST", action: "change_owner" });
    const text = JSON.stringify(attempts);
    expect(text).not.toContain("@");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(LEAD);
  });

  it("sends the Salesforce user overrides of the hosts", async () => {
    const s = await swappedBooking();
    await sql`insert into app.salesforce_user_links (user_id, sf_user_id) values (${s.b.id}, ${NEW_OWNER_SF}), (${s.a.id}, ${OLD_OWNER_SF})`;
    const n8n = fakeN8n(() => ({ body: changeOwnerAnswer() }));
    await runJob(sql, createOwnerSyncHandlers({ sql, fetch: n8n.fetch }), s.jobId);
    expect(n8n.calls[0].body.newOwner).toEqual({ email: s.b.email, sfUserId: NEW_OWNER_SF });
    expect(n8n.calls[0].body.acceptableOwners).toEqual([
      { email: s.b.email, sfUserId: NEW_OWNER_SF },
      { email: s.a.email, sfUserId: OLD_OWNER_SF },
    ]);
  });

  it("accepts every earlier host of the booking and the bookings it was rescheduled from, at most 20", async () => {
    const f = await ownerSyncBooking(sql);
    // The first booking had a primary host and a collective co-host who later left it.
    const coHost = await makeUser(sql);
    const [first] = await sql<{ start_at: Date; end_at: Date }[]>`select start_at, end_at from app.bookings where id = ${f.bookingId}`;
    await sql`
      insert into app.booking_hosts (booking_id, user_id, role, blocked_range, active, reassigned_at)
      values (${f.bookingId}, ${coHost.id}, 'collective', tstzrange(${first.start_at}, ${first.end_at}), false, now() - interval '1 hour')
    `;
    await sql`update app.bookings set status = 'rescheduled' where id = ${f.bookingId}`;
    await sql`update app.booking_hosts set active = false where booking_id = ${f.bookingId}`;
    const start = new Date(Date.now() + 2 * 86_400_000);
    const next = await makeBooking(sql, { eventTypeId: f.eventTypeId, hosts: [{ userId: f.host.id }], start, end: new Date(start.getTime() + 1_800_000) });
    await sql`update app.bookings set rescheduled_from_id = ${f.bookingId}, sf_lead_id = ${LEAD} where id = ${next}`;
    // Then 25 swaps on the new booking, one after another.
    const people = [];
    for (let i = 0; i < 25; i++) {
      const u = await makeUser(sql);
      people.push(u);
      await swapPrimary(sql, next, u.id, new Date(Date.now() - (25 - i) * 60_000));
    }
    const jobId = await ownerSyncJob(sql, next);
    const n8n = fakeN8n(() => ({ body: changeOwnerAnswer() }));
    await runJob(sql, createOwnerSyncHandlers({ sql, fetch: n8n.fetch }), jobId);

    const owners = (n8n.calls[0].body.acceptableOwners as { email: string }[]).map((o) => o.email);
    const last = people[people.length - 1];
    expect(owners).toHaveLength(20);
    // The new owner first, then the most recent earlier hosts.
    expect(owners.slice(0, 3)).toEqual([last.email, people[23].email, people[22].email]);
    expect(n8n.calls[0].body.newOwner).toEqual({ email: last.email, sfUserId: null });

    // With fewer people, the first booking's hosts, active or not and of any role, are included.
    await truncateAll(sql);
    await ownerSyncSwitch(sql, "on");
    const g = await ownerSyncBooking(sql);
    const co = await makeUser(sql);
    const [gb] = await sql<{ start_at: Date; end_at: Date }[]>`select start_at, end_at from app.bookings where id = ${g.bookingId}`;
    await sql`
      insert into app.booking_hosts (booking_id, user_id, role, blocked_range, active, reassigned_at)
      values (${g.bookingId}, ${co.id}, 'collective', tstzrange(${gb.start_at}, ${gb.end_at}), false, now() - interval '1 hour')
    `;
    await sql`update app.bookings set status = 'rescheduled' where id = ${g.bookingId}`;
    await sql`update app.booking_hosts set active = false where booking_id = ${g.bookingId}`;
    const nb = await makeBooking(sql, { eventTypeId: g.eventTypeId, hosts: [{ userId: g.host.id }], start, end: new Date(start.getTime() + 1_800_000) });
    await sql`update app.bookings set rescheduled_from_id = ${g.bookingId}, sf_lead_id = ${LEAD} where id = ${nb}`;
    const c = await makeUser(sql);
    await swapPrimary(sql, nb, c.id);
    const job2 = await ownerSyncJob(sql, nb);
    const n8n2 = fakeN8n(() => ({ body: changeOwnerAnswer() }));
    await runJob(sql, createOwnerSyncHandlers({ sql, fetch: n8n2.fetch }), job2);
    expect((n8n2.calls[0].body.acceptableOwners as { email: string }[]).map((o) => o.email)).toEqual([c.email, g.host.email, co.email]);
  });

  it("sends the override only for an admin re-sync", async () => {
    const f = await ownerSyncBooking(sql);
    const resync = await ownerSyncJob(sql, f.bookingId, { trigger: "resync", overrideOwnerGuard: true });
    const n8n = fakeN8n(() => ({ body: changeOwnerAnswer({ status: "unchanged" }) }));
    await runJob(sql, createOwnerSyncHandlers({ sql, fetch: n8n.fetch }), resync);
    expect(n8n.calls[0].body.overrideOwnerGuard).toBe(true);
    expect(n8n.calls[0].body.idempotencyKey).toMatch(new RegExp(`^${f.bookingId}:sf_owner:[0-9a-f-]{36}$`));
    expect((await jobState(sql, resync)).result).toMatchObject({ trigger: "resync", overrideOwnerGuard: true, status: "unchanged" });

    // A swap job never sends it, whatever its payload says.
    const [swap] = await sql<{ id: string }[]>`
      insert into app.jobs (kind, payload, booking_id, idempotency_key)
      values ('sf_lead_owner_sync', ${sql.json({ bookingId: f.bookingId, trigger: "swap", requestId: randomUUID(), overrideOwnerGuard: true })},
              ${f.bookingId}, ${`${f.bookingId}:sf_owner:x`})
      returning id
    `;
    await runJob(sql, createOwnerSyncHandlers({ sql, fetch: n8n.fetch }), swap.id);
    expect(n8n.calls[1].body.overrideOwnerGuard).toBe(false);
  });
});

describe("change_owner outcomes", () => {
  it("records unchanged with the Task moved", async () => {
    const s = await swappedBooking();
    const n8n = fakeN8n(() => ({ body: changeOwnerAnswer({ status: "unchanged", previousOwnerId: NEW_OWNER_SF, taskMoved: 1 }) }));
    await runJob(sql, createOwnerSyncHandlers({ sql, fetch: n8n.fetch }), s.jobId);
    expect((await jobState(sql, s.jobId)).result).toMatchObject({ status: "unchanged", taskMoved: 1, ownerApplied: true });
  });

  it.each(["owner_not_found", "owner_ambiguous", "owner_changed_elsewhere", "converted_lead", "lead_not_found", "lead_merged", "parking_owner", "hot_lead"])(
    "succeeds with skipped: %s",
    async (reason) => {
      const s = await swappedBooking();
      const n8n = fakeN8n(() => ({ body: changeOwnerAnswer({ status: "skipped", reason, previousOwnerId: null, ownerId: OLD_OWNER_SF, ownerApplied: null, taskMoved: 0 }) }));
      expect(await runJob(sql, createOwnerSyncHandlers({ sql, fetch: n8n.fetch }), s.jobId)).toBe("succeeded");
      const job = await jobState(sql, s.jobId);
      expect(job).toMatchObject({ status: "succeeded", result: { status: "skipped", reason, targetUserId: s.b.id } });
      expect((await ownerAuditEntries(sql, s.bookingId))[0].after).toMatchObject({ status: "skipped", reason });
    },
  );

  it.each([
    ["HTTP 401", { status: 401, body: { status: "error", error: "bad signature", retryable: false } }],
    ["HTTP 404", { status: 404, body: "Not Found" }],
    ["HTTP 503", { status: 503, body: { status: "error", action: "change_owner", error: "Salesforce unavailable", retryable: true } }],
    ["a network failure", new Error("connect ECONNREFUSED")],
  ] as const)("retries after %s", async (_name, answer) => {
    const s = await swappedBooking();
    const n8n = fakeN8n(() => (answer instanceof Error ? answer : { status: answer.status, body: answer.body }));
    expect(await runJob(sql, createOwnerSyncHandlers({ sql, fetch: n8n.fetch }), s.jobId)).toBe("retried");
    const job = await jobState(sql, s.jobId);
    expect(job.status).toBe("failed");
    expect(job.attempts).toBe(1);
    expect(job.run_at.getTime()).toBeGreaterThan(Date.now());
    expect(job.result).toBeNull();
    expect(await ownerAuditEntries(sql, s.bookingId)).toEqual([]);
  });

  it("retries after a timeout", async () => {
    const s = await swappedBooking();
    const hang = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      })) as unknown as typeof fetch;
    expect(await runJob(sql, createOwnerSyncHandlers({ sql, fetch: hang, timeoutMs: 50 }), s.jobId)).toBe("retried");
    expect(await jobState(sql, s.jobId)).toMatchObject({ status: "failed", last_error: "n8n request failed: timed out" });
  });

  it("fails permanently on a 422 or a skip it does not know", async () => {
    const s = await swappedBooking();
    const rejected = fakeN8n(() => ({ status: 422, body: { status: "error", action: "change_owner", error: "invalid leadId", retryable: false } }));
    expect(await runJob(sql, createOwnerSyncHandlers({ sql, fetch: rejected.fetch }), s.jobId)).toBe("dead");
    expect(await jobState(sql, s.jobId)).toMatchObject({ status: "dead", last_error: "n8n change_owner failed: invalid leadId" });
    expect(await ownerAuditEntries(sql, s.bookingId)).toEqual([]);

    const t = await swappedBooking();
    const odd = fakeN8n(() => ({ body: changeOwnerAnswer({ status: "skipped", reason: "new_reason" }) }));
    expect(await runJob(sql, createOwnerSyncHandlers({ sql, fetch: odd.fetch }), t.jobId)).toBe("dead");
    expect((await jobState(sql, t.jobId)).last_error).toBe('n8n change_owner skipped with an unknown reason "new_reason"');
  });

  it("counts transient failures towards the Lead Actions breaker on the lane", async () => {
    const n8n = fakeN8n(() => ({ status: 503, body: "unavailable" }));
    for (let i = 0; i < 5; i++) await swappedBooking();
    const report = await runSalesforceLane({ deadlineMs: 20_000, sql, handlers: createOwnerSyncHandlers({ sql, fetch: n8n.fetch }) });
    expect(report.retried).toBe(5);
    expect(report.paused).toEqual(["n8n_lead_actions"]);
    const states = await breakerStates(sql);
    expect(states.find((b) => b.name === "n8n_lead_actions")).toMatchObject({ consecutiveFailures: 5 });
    expect(states.find((b) => b.name === "n8n_lead_create")).toMatchObject({ consecutiveFailures: 0, openUntil: null });
  });
});

/**
 * A Salesforce Lead as the fake n8n keeps it: change_owner moves it to the new owner when its
 * owner is one of the acceptable people, as the real guard does.
 */
function salesforceLead(ownerEmail: string) {
  const lead = { owner: ownerEmail };
  const n8n = fakeN8n((body) => {
    const target = (body.newOwner as { email: string }).email;
    const acceptable = (body.acceptableOwners as { email: string }[]).map((o) => o.email);
    if (lead.owner === target) return { body: changeOwnerAnswer({ status: "unchanged" }) };
    if (!acceptable.includes(lead.owner) && body.overrideOwnerGuard !== true) {
      return { body: changeOwnerAnswer({ status: "skipped", reason: "owner_changed_elsewhere" }) };
    }
    lead.owner = target;
    return { body: changeOwnerAnswer({ status: "updated" }) };
  });
  return { lead, n8n };
}

describe("level-triggered ordering (spec 3.5)", () => {
  it("A to B to C, with the B job running after the C swap: the Lead ends with C", async () => {
    const f = await ownerSyncBooking(sql);
    const [b, c] = [await makeUser(sql), await makeUser(sql)];
    const sf = salesforceLead(f.host.email);
    await swapPrimary(sql, f.bookingId, b.id, new Date(Date.now() - 60_000));
    const jobB = await ownerSyncJob(sql, f.bookingId);
    await sql`update app.jobs set created_at = now() - interval '1 minute' where id = ${jobB}`;
    await swapPrimary(sql, f.bookingId, c.id);
    const jobC = await ownerSyncJob(sql, f.bookingId);
    const h = createOwnerSyncHandlers({ sql, fetch: sf.n8n.fetch });

    await runJob(sql, h, jobB);
    expect((await jobState(sql, jobB)).result).toMatchObject({ status: "skipped", reason: "superseded" });
    await runJob(sql, h, jobC);
    expect((await jobState(sql, jobC)).result).toMatchObject({ status: "updated", targetUserId: c.id });
    expect(sf.lead.owner).toBe(c.email);
    expect((sf.n8n.calls[0].body.acceptableOwners as { email: string }[]).map((o) => o.email)).toEqual([c.email, b.email, f.host.email]);
  });

  it("A to B to C, with the B job in a 503 backoff and C running first: the Lead ends with C", async () => {
    const f = await ownerSyncBooking(sql);
    const [b, c] = [await makeUser(sql), await makeUser(sql)];
    const sf = salesforceLead(f.host.email);
    await swapPrimary(sql, f.bookingId, b.id, new Date(Date.now() - 60_000));
    const jobB = await ownerSyncJob(sql, f.bookingId);
    await sql`update app.jobs set created_at = now() - interval '1 minute' where id = ${jobB}`;
    const down = fakeN8n(() => ({ status: 503, body: { status: "error", action: "change_owner", error: "Salesforce unavailable", retryable: true } }));
    expect(await runJob(sql, createOwnerSyncHandlers({ sql, fetch: down.fetch }), jobB)).toBe("retried");

    await swapPrimary(sql, f.bookingId, c.id);
    const jobC = await ownerSyncJob(sql, f.bookingId);
    const h = createOwnerSyncHandlers({ sql, fetch: sf.n8n.fetch });
    await runJob(sql, h, jobC);
    // A still owns the Lead and is acceptable: the C job moves it from A to C.
    expect((await jobState(sql, jobC)).result).toMatchObject({ status: "updated", targetUserId: c.id });
    expect(sf.lead.owner).toBe(c.email);

    // The B job's backoff ends: it syncs to the current primary host, C, which changes nothing.
    await sql`update app.jobs set run_at = now() where id = ${jobB}`;
    await runJob(sql, h, jobB);
    expect((await jobState(sql, jobB)).result).toMatchObject({ status: "unchanged", targetUserId: c.id });
    expect(sf.lead.owner).toBe(c.email);
  });

  it("swap back A to B to A: the last job syncs to A", async () => {
    const f = await ownerSyncBooking(sql);
    const b = await makeUser(sql);
    const sf = salesforceLead(f.host.email);
    const h = createOwnerSyncHandlers({ sql, fetch: sf.n8n.fetch });
    await swapPrimary(sql, f.bookingId, b.id, new Date(Date.now() - 60_000));
    await runJob(sql, h, await ownerSyncJob(sql, f.bookingId));
    expect(sf.lead.owner).toBe(b.email);
    await swapPrimary(sql, f.bookingId, f.host.id);
    const back = await ownerSyncJob(sql, f.bookingId);
    await runJob(sql, h, back);
    expect((await jobState(sql, back)).result).toMatchObject({ status: "updated", targetUserId: f.host.id });
    expect(sf.lead.owner).toBe(f.host.email);
  });
});
