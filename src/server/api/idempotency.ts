import "server-only";
import { sha256Hex } from "@/server/crypto/random";

/**
 * Caller-scoped idempotency keys for the REST API and MCP. The booking engine accepts only
 * [A-Za-z0-9_-]{8,100}, while callers may send any 8 to 200 character string, so the scoped key
 * is a hash: "api_" plus the hex SHA-256 of "<caller user id>:<key>". Two admins or automations
 * using the same key therefore never collide. Used for bookings (app.bookings.idempotency_key),
 * host swaps (the booking.reassign audit entry's after.requestKey) and time off
 * (app.api_idempotency_keys).
 */
export function apiIdempotencyKey(callerUserId: string, key: string): string;
export function apiIdempotencyKey(callerUserId: string, key: string | null | undefined): string | null;
export function apiIdempotencyKey(callerUserId: string, key: string | null | undefined): string | null {
  return key ? `api_${sha256Hex(`${callerUserId}:${key}`)}` : null;
}

/** Stable JSON: object keys sorted at every level, so equal bodies hash equally. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** Hex SHA-256 of the canonical JSON of a request body (app.api_idempotency_keys.request_hash). */
export function requestHash(body: unknown): string {
  return sha256Hex(canonicalJson(body));
}
