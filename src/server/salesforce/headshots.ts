import "server-only";
import { z } from "zod";
import { env } from "@/server/env";
import { NONCE_HEADER, signRequest } from "@/server/crypto/hmac";
import { randomToken } from "@/server/crypto/random";
import { integrationSettings } from "@/server/settings/integrations";
import { writeAudit } from "@/server/audit";
import type { Tx } from "@/server/db/client";
import { planHeadshotSync, type AppUserPhoto, type HeadshotChange, type PhotoSource, type SalesforceHeadshot } from "@/server/salesforce/headshot-plan";

/**
 * Salesforce headshot sync: copies each active Salesforce user's photo URL (Headshot_Photo__c,
 * else User_Photo_URL__c) into app.users.photo_url, matched by lowercased email.
 *
 * The app never calls Salesforce directly. It POSTs a signed request (N8N_SIGNING_SECRET,
 * X-BTC-Timestamp / X-BTC-Signature, as for the other n8n workflows) to
 * {N8N_BASE_URL}{N8N_HEADSHOT_WEBHOOK_PATH}, the n8n workflow "BTC Scheduler - SF User
 * Headshots" (n8n/sf-user-headshots.json), which answers with
 * { users: [{ email, headshotPhotoUrl, userPhotoUrl }] } for active standard users.
 *
 * Runs daily from /api/cron/headshot-sync (service connection) and from Admin > Users > Sync
 * headshots now (the admin's session, under row-level security). Each run writes one
 * user.headshot_sync audit entry with the counts and each user's before and after URL, in the
 * transaction that applies the updates. Responses are never logged.
 */

export const HEADSHOT_TIMEOUT_MS = 30_000;
/** Largest response body read; about 120 users take well under 100 KB. */
const MAX_BODY_BYTES = 4_000_000;

export const headshotResponseSchema = z.object({
  users: z
    .array(
      z.object({
        email: z.string().max(320),
        headshotPhotoUrl: z.string().max(4096).nullish().transform((v) => v ?? null),
        userPhotoUrl: z.string().max(4096).nullish().transform((v) => v ?? null),
      }),
    )
    .max(20_000),
});

export type HeadshotFetchOutcome = { ok: true; users: SalesforceHeadshot[] } | { ok: false; reason: string };

export type HeadshotFetchOptions = {
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Unix seconds, for signing. */
  now?: () => number;
};

/** The n8n workflow URL: N8N_BASE_URL followed by N8N_HEADSHOT_WEBHOOK_PATH. */
export function n8nHeadshotUrl(): string {
  const e = env();
  return `${e.N8N_BASE_URL.replace(/\/+$/, "")}${e.N8N_HEADSHOT_WEBHOOK_PATH}`;
}

/** Reads the active Salesforce users' photo fields through n8n. Reasons never contain values. */
export async function fetchSalesforceHeadshots(opts: HeadshotFetchOptions = {}): Promise<HeadshotFetchOutcome> {
  const secret = (await integrationSettings()).N8N_SIGNING_SECRET;
  if (!secret) return { ok: false, reason: "N8N_SIGNING_SECRET is not configured" };
  const body = JSON.stringify({ source: "btc-scheduler", contract: 1, requestedAt: new Date().toISOString() });
  let res: Response;
  try {
    res = await (opts.fetch ?? fetch)(n8nHeadshotUrl(), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...signRequest(secret, body, opts.now?.()),
        [NONCE_HEADER]: randomToken(16),
      },
      body,
      signal: AbortSignal.timeout(opts.timeoutMs ?? HEADSHOT_TIMEOUT_MS),
      cache: "no-store",
      redirect: "error",
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    return { ok: false, reason: name === "TimeoutError" || name === "AbortError" ? "n8n request timed out" : "n8n request failed" };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return { ok: false, reason: res.status === 401 ? "n8n rejected the request signature (HTTP 401)" : `n8n returned HTTP ${res.status}` };
  }
  let json: unknown;
  try {
    const text = await res.text();
    if (text.length > MAX_BODY_BYTES) return { ok: false, reason: "n8n response is too large" };
    json = JSON.parse(text);
  } catch {
    return { ok: false, reason: "n8n response is not JSON" };
  }
  const parsed = headshotResponseSchema.safeParse(json);
  if (!parsed.success) return { ok: false, reason: "n8n response does not match the headshot contract" };
  return { ok: true, users: parsed.data.users };
}

export type HeadshotSyncSummary = {
  sfUsers: number;
  updated: number;
  unchanged: number;
  skipped: number;
  skippedManual: number;
  skippedNoPhoto: number;
  unmatched: number;
};

/**
 * Applies the Salesforce values in `tx` and writes the run's audit entry. The matched rows are
 * locked, so concurrent runs (cron and an admin) apply one after the other. On an admin's
 * session row-level security limits the update to admins (users_update_self).
 */
export async function applyHeadshotSync(tx: Tx, sfUsers: readonly SalesforceHeadshot[], actorUserId: string | null): Promise<HeadshotSyncSummary> {
  const emails = [...new Set(sfUsers.map((u) => u.email.trim().toLowerCase()).filter(Boolean))];
  const rows = emails.length
    ? await tx<{ id: string; email: string; photo_url: string | null; photo_source: PhotoSource | null }[]>`
        select id, email, photo_url, photo_source from app.users
        where lower(email) = any(${emails}::text[])
        order by id
        for update
      `
    : [];
  const appUsers: AppUserPhoto[] = rows.map((r) => ({ id: r.id, email: r.email, photoUrl: r.photo_url, photoSource: r.photo_source }));
  const plan = planHeadshotSync(sfUsers, appUsers);
  const applied: HeadshotChange[] = [];
  for (const c of plan.changes) {
    const updated = await tx`
      update app.users set photo_url = ${c.after}, photo_source = 'salesforce'
      where id = ${c.userId} and photo_source is distinct from 'manual'
    `;
    if (updated.count === 1) applied.push(c);
  }
  const summary: HeadshotSyncSummary = {
    sfUsers: sfUsers.length,
    updated: applied.length,
    unchanged: plan.unchanged,
    skipped: plan.skippedManual + plan.skippedNoPhoto,
    skippedManual: plan.skippedManual,
    skippedNoPhoto: plan.skippedNoPhoto,
    unmatched: plan.unmatched,
  };
  await writeAudit(tx, {
    actorUserId,
    action: "user.headshot_sync",
    entityType: "user",
    entityId: null,
    after: { ...summary, changes: applied },
    ...(actorUserId ? {} : { via: "system" as const }),
  });
  return summary;
}

/** Plain summary for the admin message and the cron response. */
export function describeHeadshotSync(s: HeadshotSyncSummary): string {
  const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  return `Headshots synced: ${n(s.updated, "photo", "photos")} updated, ${s.unchanged} unchanged, ${s.skipped} skipped (${s.skippedManual} set by hand, ${s.skippedNoPhoto} without a usable Salesforce photo).`;
}
