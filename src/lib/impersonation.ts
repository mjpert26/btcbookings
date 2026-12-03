import { ROLE_LABEL, type Role } from "@/lib/permissions";

/**
 * Admin "Sign in as": rules shared by the server and the UI. See
 * docs/superpowers/specs/2026-12-03-admin-sign-in-as-design.md.
 */

/** Hard limit of one "Sign in as". There is no renewal. */
export const IMPERSONATION_MINUTES = 60;

/** Shown wherever an action is not available while an admin is signed in as someone else. */
export const IMPERSONATION_BLOCKED = "Not available while signed in as someone else.";

/** Why a "Sign in as" was refused. */
export type StartRefusal = "not_admin" | "already_impersonating" | "target_not_found" | "target_inactive" | "target_is_admin" | "self";

export const START_REFUSAL_MESSAGE: Record<StartRefusal, string> = {
  not_admin: "Only admins can sign in as someone else.",
  already_impersonating: "Return to admin before signing in as someone else.",
  target_not_found: "User not found.",
  target_inactive: "Deactivated users cannot be signed in as.",
  target_is_admin: "Admins cannot be signed in as.",
  self: "You cannot sign in as yourself.",
};

/** True for the users an admin may sign in as: active agents and managers. */
export function canBeImpersonated(target: { role: Role; isActive: boolean }): boolean {
  return target.isActive && (target.role === "user" || target.role === "manager");
}

/**
 * Why `starter` may not sign in as `target`, or null when allowed. `starter.impersonator` is
 * set when the request is already signed in as someone else.
 */
export function impersonationRefusal(
  starter: { id: string; role: Role; impersonator: unknown },
  target: { id: string; role: Role; isActive: boolean } | null,
): StartRefusal | null {
  if (starter.impersonator) return "already_impersonating";
  if (starter.role !== "admin") return "not_admin";
  if (!target) return "target_not_found";
  if (target.id === starter.id) return "self";
  if (target.role === "admin") return "target_is_admin";
  if (!target.isActive) return "target_inactive";
  return null;
}

/** Whole minutes in `ms`, rounded up, never negative. */
export function wholeMinutes(ms: number): number {
  return Math.max(0, Math.ceil(ms / 60_000));
}

/** Whole minutes left before `expiresAt`, rounded up, never negative. */
export function minutesLeft(expiresAt: Date, now: Date): number {
  return wholeMinutes(expiresAt.getTime() - now.getTime());
}

/**
 * Identifies who the app is showing in a browser: the effective user, their role and, while an
 * admin is signed in as them, when that ends. Open tabs compare it to notice a Sign in as or
 * Return to admin made in another tab, and a role change that alters the navigation. Holds no
 * secret.
 */
export function signedInAsState(user: { id: string; role: Role; impersonator: { expiresAt: Date } | null }): string {
  return `${user.id}|${user.role}|${user.impersonator ? user.impersonator.expiresAt.toISOString() : ""}`;
}

/**
 * True when `reported` (the `state` from GET /api/auth/state) means the tab must refresh: a
 * state other than the tab's own `current`, or null, which the endpoint returns when the
 * session has ended (signed out in another tab, revoked or expired); the refresh then sends
 * the tab to sign-in. False for anything else that a failed or unexpected response yields: a
 * refresh that fails makes Next.js reload the whole page, which loses unsaved input.
 */
export function signedInAsStateChanged(current: string, reported: unknown): boolean {
  if (reported === null) return true;
  return typeof reported === "string" && reported !== "" && reported !== current;
}

/**
 * The banner's sentence without the minutes left. The banner announces it once, as a status;
 * the minutes are shown after it but are not live, so a screen reader does not re-read the
 * banner every minute.
 */
export function impersonationBannerIntro(target: { name: string; role: Role }): string {
  return `You're signed in as ${target.name} (${ROLE_LABEL[target.role]}). Changes are recorded under your name.`;
}

/** The banner text shown on every internal page while an admin is signed in as someone else. */
export function impersonationBannerText(target: { name: string; role: Role }, minutes: number): string {
  return `${impersonationBannerIntro(target)} ${minutes} min left.`;
}

/** Minutes left at which the banner warns screen reader users. */
const WARN_AT_MINUTES = [5, 1];

/** What the banner's hidden live region says: "{N} min left." at 5 and 1 minutes, else nothing. */
export function minutesLeftWarning(minutes: number): string {
  return WARN_AT_MINUTES.includes(minutes) ? `${minutes} min left.` : "";
}
