import "server-only";
import { env } from "@/server/env";
import { logErrorAfterResponse } from "@/server/errors/log";
import { integrationSettings, settingUnavailable } from "@/server/settings/integrations";

export type TurnstileResult = { ok: true } | { ok: false; reason: string };

/** The action each protected public form sends with its widget (data-action), checked here. */
export const TURNSTILE_ACTIONS = ["book", "reschedule", "cancel", "lookup"] as const;
export type TurnstileAction = (typeof TURNSTILE_ACTIONS)[number];

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1"]);

/**
 * Frontend hostnames whose tokens are accepted: TURNSTILE_HOSTNAMES, else the hostname of
 * APP_BASE_URL. localhost and 127.0.0.1 are never accepted in production.
 */
export function turnstileHostnames(): Set<string> {
  const e = env();
  const listed = (e.TURNSTILE_HOSTNAMES ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const hosts = listed.length ? listed : [new URL(e.APP_BASE_URL).hostname.toLowerCase()];
  return new Set(e.NODE_ENV === "production" ? hosts.filter((h) => !LOCAL_HOSTNAMES.has(h)) : hosts);
}

export const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export type SiteverifyResult = { success: boolean; errorCodes: string[]; action: string | null; hostname: string | null };

/**
 * Calls Cloudflare's siteverify endpoint. Throws when Cloudflare cannot be reached, answers
 * with a non-2xx status, or does not answer with JSON within ten seconds. The secret is sent
 * only in the request body.
 */
export async function siteverify(
  secret: string,
  token: string,
  remoteIp?: string,
  fetchImpl: (input: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<SiteverifyResult> {
  const body = new URLSearchParams({ secret, response: token });
  if (remoteIp) body.set("remoteip", remoteIp);
  const res = await fetchImpl(TURNSTILE_VERIFY_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`siteverify ${res.status}`);
  const json = (await res.json()) as { success?: boolean; "error-codes"?: unknown; action?: unknown; hostname?: unknown };
  return {
    success: json.success === true,
    errorCodes: Array.isArray(json["error-codes"]) ? json["error-codes"].map(String) : [],
    action: typeof json.action === "string" ? json.action : null,
    hostname: typeof json.hostname === "string" ? json.hostname.toLowerCase() : null,
  };
}

/**
 * Verifies a Cloudflare Turnstile token server-side. Turnstile is optional: when the
 * TURNSTILE_SECRET_KEY setting (Admin > Settings, else Vercel) is not set, verification is
 * skipped in every environment and the public forms rely on their other protections
 * (same-origin check, per-IP and per-email rate limits, and daily volume caps). Setting the
 * secret turns verification on.
 *
 * When the secret may be set in Admin > Settings but could not be read (the settings table
 * was unreadable on this instance, or the stored secret does not decrypt) and Vercel has no
 * secret, verification fails closed with `settings_unavailable`, as it does when Cloudflare
 * cannot be reached.
 *
 * A token passes only when Cloudflare reports success, the token's action equals the form's
 * action, and the token was issued on an accepted hostname (turnstileHostnames()). Tokens are
 * single-use: Cloudflare answers a replayed token with timeout-or-duplicate.
 */
export async function verifyTurnstile(
  token: string | null | undefined,
  opts: { action: TurnstileAction; remoteIp?: string; fetchImpl?: typeof fetch },
): Promise<TurnstileResult> {
  const config = await integrationSettings();
  const secret = config.TURNSTILE_SECRET_KEY;
  if (!secret) return settingUnavailable(config, "TURNSTILE_SECRET_KEY") ? { ok: false, reason: "settings_unavailable" } : { ok: true };
  if (typeof token !== "string" || token.length === 0 || token.length > 2048) return { ok: false, reason: "missing_token" };
  const hostnames = turnstileHostnames();
  if (hostnames.size === 0) return { ok: false, reason: "no_hostnames" };
  let result: SiteverifyResult;
  try {
    result = await siteverify(secret, token, opts.remoteIp, opts.fetchImpl ?? fetch);
  } catch {
    return { ok: false, reason: "turnstile_unreachable" };
  }
  if (!result.success) return { ok: false, reason: (result.errorCodes.length ? result.errorCodes : ["failed"]).join(",") };
  if (result.action !== opts.action) return { ok: false, reason: "action_mismatch" };
  if (!result.hostname || !hostnames.has(result.hostname)) return { ok: false, reason: "hostname_mismatch" };
  return { ok: true };
}

/**
 * Failure reasons caused by the visitor or a bot rather than by this deployment: no token, a
 * token Cloudflare reports as missing, invalid, expired or already redeemed, or a valid token
 * solved on another form (action_mismatch). Each form's widget action is fixed in code and
 * typed to TurnstileAction, so a mismatch in production means a token was carried from one
 * form to another (anyone can solve the home page widget and post its token elsewhere);
 * reporting it as a configuration failure would let anyone raise admin alerts.
 */
const VISITOR_FAILURE_CODES = new Set(["missing_token", "missing-input-response", "invalid-input-response", "timeout-or-duplicate", "action_mismatch"]);

/**
 * `visitor`: an ordinary failed or replayed challenge, or a token from another form.
 * `configuration`: a failure that blocks every invitee until someone fixes it, such as a
 * wrong or unreadable secret, a hostname that does not match, a missing site key, or
 * Cloudflare being unreachable. Unknown reasons count as configuration failures so that they
 * are seen.
 */
export type TurnstileFailureKind = "visitor" | "configuration";

/** The individual codes in a verifyTurnstile() reason (Cloudflare error codes are comma-joined). */
export function turnstileReasonCodes(reason: string): string[] {
  return reason
    .split(",")
    .map((c) => c.trim().slice(0, 64))
    .filter(Boolean)
    .slice(0, 10);
}

export function turnstileFailureKind(reason: string): TurnstileFailureKind {
  const codes = turnstileReasonCodes(reason);
  return codes.length > 0 && codes.every((c) => VISITOR_FAILURE_CODES.has(c)) ? "visitor" : "configuration";
}

class TurnstileConfigurationError extends Error {
  override name = "TurnstileConfigurationError";
}

/**
 * Reports a failed verification. Every failure gets a structured console.warn with the action
 * and reason codes. Configuration failures are also recorded in the error log (after the
 * response is sent) with a fingerprint that is stable per route, action and reason, so a
 * misconfiguration shows up in Admin > Errors as one entry with a count. The token, the IP
 * address and the form's contents are never logged. Never throws.
 */
export async function reportTurnstileFailure(reason: string, opts: { action: TurnstileAction; route: string }): Promise<void> {
  try {
    let codes = turnstileReasonCodes(reason);
    let kind = turnstileFailureKind(reason);
    if (kind === "visitor" && codes.includes("missing_token")) {
      // Without a site key the forms render no widget, so every request arrives without a token.
      const config = await integrationSettings();
      if (!config.TURNSTILE_SITE_KEY) {
        kind = "configuration";
        codes = ["site_key_missing"];
      }
    }
    console.warn("[turnstile] verification failed", { action: opts.action, kind, codes });
    if (kind === "visitor") return;
    const hostnameProblem = codes.includes("hostname_mismatch") || codes.includes("no_hostnames");
    await logErrorAfterResponse(new TurnstileConfigurationError(`Turnstile verification failed for action ${opts.action}: ${codes.join(", ")}`), {
      source: "route",
      route: opts.route,
      method: "POST",
      context: { action: opts.action, codes, ...(hostnameProblem ? { acceptedHostnames: [...turnstileHostnames()] } : {}) },
    });
  } catch {
    console.error("[turnstile] could not report a verification failure");
  }
}
