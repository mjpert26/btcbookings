import "server-only";
import type { Db } from "@/server/db/client";
import { env } from "@/server/env";
import { IntegrationSettingUnavailableError, integrationSettings } from "@/server/settings/integrations";

/**
 * Launch switches (spec section 12), set in Admin > Settings (group "Salesforce owner sync and
 * no-shows") or in Vercel. Unset values give the deploy values: rep no-show mode off, the rep
 * no-show Task on, owner sync off, Lead Id match off.
 *
 * - launchSwitches(): through integrationSettings() (30-second cache). Use it in job handlers,
 *   cron routes and pages. It throws IntegrationSettingUnavailableError while the switch values
 *   in Admin > Settings cannot be read on this instance, so a job retries instead of acting on
 *   a Vercel value or default that the panel may override.
 * - launchSwitchesIn(db): reads the plain values on `db` directly. Use it inside an open
 *   transaction (for example the swap transaction), so queuing never waits for a second pooled
 *   connection, the same reason bookingNotifyConfig() reads on its caller's connection. `db`
 *   must be the service connection or an admin's transaction: app.integration_settings is
 *   admin-only under row-level security, so a non-admin's transaction is refused
 *   (assertAdminReadable) instead of silently falling back to the Vercel values.
 *
 * Rep no-show checks need REP_NO_SHOW_SINCE: while it is missing or not a valid instant, the
 * effective mode is "off" whatever REP_NO_SHOW_MODE says.
 */

export const LAUNCH_SWITCH_KEYS = [
  "REP_NO_SHOW_MODE",
  "REP_NO_SHOW_SINCE",
  "REP_NO_SHOW_SF_TASK",
  "SF_LEAD_OWNER_SYNC",
  "SF_LEAD_ID_MATCH",
] as const;
export type LaunchSwitchKey = (typeof LAUNCH_SWITCH_KEYS)[number];

export type RepNoShowMode = "off" | "record" | "notify";

export type LaunchSwitches = {
  /** Effective mode: "off" while repNoShowSince is null. */
  repNoShowMode: RepNoShowMode;
  /** The configured mode, before the REP_NO_SHOW_SINCE rule. */
  repNoShowModeSetting: RepNoShowMode;
  /** Meetings that ended before this instant are never checked. */
  repNoShowSince: Date | null;
  /** In notify mode, whether the Salesforce Task is written. */
  repNoShowSfTask: boolean;
  /** Global kill switch of the Lead owner sync on host changes. */
  sfLeadOwnerSync: boolean;
  /** Whether API bookings with a requested Lead Id send leadId to Lead Create. */
  sfLeadIdMatch: boolean;
};

export type LaunchSwitchValues = Partial<Record<LaunchSwitchKey, string | null | undefined>>;

function onOff(value: string | null | undefined, fallback: boolean): boolean {
  const v = value?.trim().toLowerCase();
  if (v === "on") return true;
  if (v === "off") return false;
  return fallback;
}

function mode(value: string | null | undefined): RepNoShowMode {
  const v = value?.trim().toLowerCase();
  return v === "record" || v === "notify" ? v : "off";
}

function instant(value: string | null | undefined): Date | null {
  if (!value?.trim()) return null;
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? new Date(ms) : null;
}

/** The switches for raw values. Unknown or empty values give the deploy values. */
export function parseLaunchSwitches(values: LaunchSwitchValues): LaunchSwitches {
  const since = instant(values.REP_NO_SHOW_SINCE);
  const setting = mode(values.REP_NO_SHOW_MODE);
  return {
    repNoShowMode: since ? setting : "off",
    repNoShowModeSetting: setting,
    repNoShowSince: since,
    repNoShowSfTask: onOff(values.REP_NO_SHOW_SF_TASK, true),
    sfLeadOwnerSync: onOff(values.SF_LEAD_OWNER_SYNC, false),
    sfLeadIdMatch: onOff(values.SF_LEAD_ID_MATCH, false),
  };
}

/**
 * Why a set of switch values cannot be saved, or null. Used by Admin > Settings when a value
 * of REP_NO_SHOW_MODE or REP_NO_SHOW_SINCE is saved or removed.
 */
export function launchSwitchProblem(values: LaunchSwitchValues): string | null {
  const s = parseLaunchSwitches(values);
  if (s.repNoShowModeSetting !== "off" && !s.repNoShowSince) {
    return 'Set "Check meetings that end after" before turning rep no-show checks on, and keep it while they are on.';
  }
  return null;
}

/**
 * The switches as integrationSettings() resolves them (Admin > Settings, else Vercel).
 *
 * Throws IntegrationSettingUnavailableError (not a PermanentJobError, so jobs retry) when a
 * switch is in IntegrationConfig.unavailable: no read of Admin > Settings has succeeded on
 * this instance yet. A panel value wins over Vercel's, so neither the Vercel value nor the
 * default is a reliable answer then, even when Vercel sets one. A page that only shows the
 * switches can catch the error.
 */
export async function launchSwitches(opts: { fresh?: boolean } = {}): Promise<LaunchSwitches> {
  const cfg = await integrationSettings(opts);
  const unavailable = LAUNCH_SWITCH_KEYS.find((key) => cfg.unavailable.includes(key));
  if (unavailable) throw new IntegrationSettingUnavailableError(unavailable);
  return parseLaunchSwitches({
    REP_NO_SHOW_MODE: cfg.REP_NO_SHOW_MODE,
    REP_NO_SHOW_SINCE: cfg.REP_NO_SHOW_SINCE,
    REP_NO_SHOW_SF_TASK: cfg.REP_NO_SHOW_SF_TASK,
    SF_LEAD_OWNER_SYNC: cfg.SF_LEAD_OWNER_SYNC,
    SF_LEAD_ID_MATCH: cfg.SF_LEAD_ID_MATCH,
  });
}

/**
 * Throws unless `db` can read admin-only settings: the service connection, or the transaction
 * of an admin (withUser). Under a non-admin's row-level security, app.integration_settings and
 * app.event_type_sf_settings read as empty, which would turn a kill switch or a page setting
 * into a silent wrong answer. `what` names the caller in the message.
 */
export async function assertAdminReadable(db: Db, what: string): Promise<void> {
  const [r] = await db<{ restricted: boolean }[]>`select current_user = 'app_user' and not app.is_admin() as restricted`;
  if (r.restricted) {
    throw new Error(`${what} needs the service connection or an admin's transaction: the settings it reads are admin-only.`);
  }
}

/**
 * The raw switch values read on `db`: the Admin > Settings value, else the Vercel value. `db`
 * is the service connection or an admin's transaction (assertAdminReadable).
 */
export async function launchSwitchValuesIn(db: Db): Promise<LaunchSwitchValues> {
  await assertAdminReadable(db, "launchSwitchValuesIn");
  const rows = await db<{ key: string; value_plain: string | null }[]>`
    select key, value_plain from app.integration_settings
    where key = any(${[...LAUNCH_SWITCH_KEYS]}::text[]) and not is_secret
  `;
  const panel = new Map(rows.map((r) => [r.key, r.value_plain ?? undefined]));
  const e = env();
  const values: LaunchSwitchValues = {};
  for (const key of LAUNCH_SWITCH_KEYS) values[key] = panel.get(key) ?? e[key];
  return values;
}

/** The switches read on `db` (normally an open transaction), with the Vercel values as fallback. */
export async function launchSwitchesIn(db: Db): Promise<LaunchSwitches> {
  return parseLaunchSwitches(await launchSwitchValuesIn(db));
}
