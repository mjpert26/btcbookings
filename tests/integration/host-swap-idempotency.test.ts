import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { swapBookingHost, SwapError, type SwapActor, type SwapRequest } from "@/server/booking/swap";
import { apiIdempotencyKey } from "@/server/api/idempotency";
import { actorOf, busyAt, insertBooking, live, swapWorld } from "./host-swap-world";

/**
 * Idempotency keys of the swap (spec 2.1 item 7): scoped to the caller, stored in the audit
 * entry, replayed with replayed: true even after the hosts changed, and a conflict when the
 * same key comes with a different request.
 */

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb(10);
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
});

const KEY = "swap-request-0001";

const swap = (actor: SwapActor, req: SwapRequest, liveBusy = live()) => swapBookingHost(actor, req, { liveBusy });

async function refusal(p: Promise<unknown>): Promise<SwapError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof SwapError) return err;
    throw err;
  }
  throw new Error("expected a SwapError");
}

const counts = async () => {
  const [r] = await sql<{ audit: number; jobs: number }[]>`
    select (select count(*)::int from app.audit_log) as audit, (select count(*)::int from app.jobs) as jobs
  `;
  return r;
};

describe("swap idempotency keys", () => {
  it("stores the caller-scoped key and replays the stored result, even after the hosts changed", async () => {
    const w = await swapWorld(sql);
    const admin = await actorOf(sql, w.admin.id, "api");
    const first = await swap(admin, { bookingId: w.bookingId, toUserId: w.mia.id, idempotencyKey: KEY });
    expect(first).toMatchObject({ changed: true, replayed: false });
    const [entry] = await sql<{ after: Record<string, unknown> }[]>`select after from app.audit_log where action = 'booking.reassign'`;
    expect(entry.after.requestKey).toBe(apiIdempotencyKey(w.admin.id, KEY));

    const before = await counts();
    const again = await swap(admin, { bookingId: w.bookingId, toUserId: w.mia.id, idempotencyKey: KEY });
    expect(again).toEqual({ ...first, replayed: true });
    expect(await counts()).toEqual(before);

    // Another swap moves the booking on; the key still answers with its own swap.
    await swap(admin, { bookingId: w.bookingId, toUserId: w.oz.id });
    expect(await swap(admin, { bookingId: w.bookingId, toUserId: w.mia.id, idempotencyKey: KEY })).toEqual({ ...first, replayed: true });
  });

  it("replays a forced swap only with the same reason", async () => {
    const w = await swapWorld(sql);
    const admin = await actorOf(sql, w.admin.id, "api");
    const busy = live({ [w.mia.id]: [busyAt(w.start, w.end)] });
    const req = { bookingId: w.bookingId, toUserId: w.mia.id, force: true, reason: "Ann is travelling", idempotencyKey: KEY };
    const first = await swap(admin, req, busy);
    expect(first.forced).toBe(true);
    expect(await swap(admin, req, busy)).toEqual({ ...first, replayed: true });
    expect((await refusal(swap(admin, { ...req, reason: "Another reason" }, busy))).code).toBe("idempotency_conflict");
    expect((await refusal(swap(admin, { ...req, force: false, reason: null }, busy))).code).toBe("idempotency_conflict");
  });

  it("answers idempotency_conflict for the same key with another target, host or booking", async () => {
    const w = await swapWorld(sql, { mode: "collective" });
    const admin = await actorOf(sql, w.admin.id, "api");
    await swap(admin, { bookingId: w.bookingId, toUserId: w.mia.id, fromUserId: w.cal.id, idempotencyKey: KEY });
    expect((await refusal(swap(admin, { bookingId: w.bookingId, toUserId: w.oz.id, fromUserId: w.cal.id, idempotencyKey: KEY }))).code).toBe("idempotency_conflict");
    expect((await refusal(swap(admin, { bookingId: w.bookingId, toUserId: w.mia.id, fromUserId: w.ann.id, idempotencyKey: KEY }))).code).toBe("idempotency_conflict");
    const other = await insertBooking(sql, {
      eventTypeId: w.eventTypeId,
      start: new Date(w.start.getTime() + 86_400_000),
      end: new Date(w.end.getTime() + 86_400_000),
      hosts: [{ userId: w.ann.id, role: "primary" }],
    });
    expect((await refusal(swap(admin, { bookingId: other, toUserId: w.mia.id, idempotencyKey: KEY }))).code).toBe("idempotency_conflict");
  });

  it("treats ids in upper case as the same ids, for the host to replace and for a repeat", async () => {
    const w = await swapWorld(sql);
    const admin = await actorOf(sql, w.admin.id, "api");
    const upper = { bookingId: w.bookingId.toUpperCase(), toUserId: w.mia.id.toUpperCase(), fromUserId: w.ann.id.toUpperCase(), idempotencyKey: KEY };
    const first = await swap(admin, upper);
    expect(first).toMatchObject({ changed: true, replayed: false, fromUserId: w.ann.id, toUserId: w.mia.id });
    expect(await swap(admin, upper)).toEqual({ ...first, replayed: true });
    expect(await swap(admin, { bookingId: w.bookingId, toUserId: w.mia.id, fromUserId: w.ann.id, idempotencyKey: KEY })).toEqual({ ...first, replayed: true });
  });

  it("keeps two callers' keys apart", async () => {
    const w = await swapWorld(sql);
    const secondAdmin = await makeUser(sql, { role: "admin" });
    await swap(await actorOf(sql, w.admin.id, "api"), { bookingId: w.bookingId, toUserId: w.mia.id, idempotencyKey: KEY });
    const r = await swap(await actorOf(sql, secondAdmin.id, "api"), { bookingId: w.bookingId, toUserId: w.oz.id, fromUserId: w.mia.id, idempotencyKey: KEY });
    expect(r).toMatchObject({ changed: true, replayed: false, toUserId: w.oz.id });
  });

  it("checks the key's length", async () => {
    const w = await swapWorld(sql);
    const admin = await actorOf(sql, w.admin.id, "api");
    for (const key of ["short-7", "k".repeat(201)]) {
      expect((await refusal(swap(admin, { bookingId: w.bookingId, toUserId: w.mia.id, idempotencyKey: key }))).code, key).toBe("invalid_request");
    }
  });

  it("swaps once for two simultaneous requests with the same key", async () => {
    const w = await swapWorld(sql);
    const admin = await actorOf(sql, w.admin.id, "mcp");
    const req = { bookingId: w.bookingId, toUserId: w.mia.id, idempotencyKey: KEY };
    const results = await Promise.all([swap(admin, req), swap(admin, req)]);
    expect(results.map((r) => r.replayed).sort()).toEqual([false, true]);
    expect(results[0].id).toBe(results[1].id);
    expect(await sql`select 1 from app.audit_log where action = 'booking.reassign'`).toHaveLength(1);
  });
});
