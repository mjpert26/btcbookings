import { randomUUID } from "node:crypto";
import type { Sql } from "@/server/db/client";

/**
 * Fixtures for the swap message tests (work package C). The swap service is work package B's;
 * these tests only need the rows a swap leaves behind, so swapHostRows() writes them the way
 * spec 2.4 does: the new host takes the old host's role and blocked range, and the old host's
 * row is set inactive with reassigned_at, in one transaction (so assigned_at = reassigned_at).
 */
export async function swapHostRows(
  sql: Sql,
  p: { bookingId: string; fromUserId: string; toUserId: string; assignment?: "swap" | "swap_forced" },
): Promise<void> {
  await sql.begin(async (tx) => {
    const [from] = await tx<{ role: string }[]>`
      select role from app.booking_hosts where booking_id = ${p.bookingId} and user_id = ${p.fromUserId}
    `;
    await tx`delete from app.booking_hosts where booking_id = ${p.bookingId} and user_id = ${p.toUserId} and not active`;
    await tx`
      insert into app.booking_hosts (booking_id, user_id, role, blocked_range, active, assignment)
      select booking_id, ${p.toUserId}, role, blocked_range, true, ${p.assignment ?? "swap"}
      from app.booking_hosts where booking_id = ${p.bookingId} and user_id = ${p.fromUserId}
    `;
    await tx`
      update app.booking_hosts set active = false, reassigned_at = now()
      where booking_id = ${p.bookingId} and user_id = ${p.fromUserId}
    `;
    if (!from) throw new Error("swapHostRows: the old host is not on the booking");
  });
}

/** A HostSwapRef for email payloads. */
export function swapRef(p: { actorUserId: string; fromUserId: string; toUserId: string; swapId?: string }) {
  return { swapId: p.swapId ?? randomUUID(), actorUserId: p.actorUserId, fromUserId: p.fromUserId, toUserId: p.toUserId };
}

export async function setSetting(sql: Sql, key: string, value: string): Promise<void> {
  await sql`
    insert into app.integration_settings (key, is_secret, value_plain) values (${key}, false, ${value})
    on conflict (key) do update set value_plain = excluded.value_plain
  `;
}

/** Inserts a job row as the swap would enqueue it and returns what a handler receives. */
export async function insertJob(
  sql: Sql,
  p: { kind: string; bookingId: string; payload: Record<string, unknown>; key: string },
): Promise<{ id: string; payload: Record<string, unknown>; idempotency_key: string }> {
  const [row] = await sql<{ id: string; payload: Record<string, unknown>; idempotency_key: string }[]>`
    insert into app.jobs (kind, payload, idempotency_key, booking_id)
    values (${p.kind}, ${sql.json(p.payload as never)}, ${p.key}, ${p.bookingId})
    returning id, payload, idempotency_key
  `;
  return row;
}
