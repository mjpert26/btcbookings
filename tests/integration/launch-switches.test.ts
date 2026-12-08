import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { serviceTx, setServiceClient, withUser, type Sql } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { resetEnvCache } from "@/server/env";
import { IntegrationSettingUnavailableError, resetIntegrationSettingsCache } from "@/server/settings/integrations";
import { removeIntegrationSetting, setIntegrationSetting, SettingsError } from "@/server/settings/admin";
import { launchSwitches, launchSwitchesIn } from "@/server/settings/switches";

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
  vi.unstubAllEnvs();
  resetEnvCache();
  resetIntegrationSettingsCache();
});

async function adminSession(): Promise<SessionUser> {
  const u = await makeUser(sql, { role: "admin", name: "Ada Admin" });
  return { id: u.id, email: u.email, name: "Ada Admin", slug: u.id, role: "admin", timezone: "America/New_York", languages: ["en"], photoUrl: null, calendarStatus: null, impersonator: null };
}

const recent = () => new Date(Date.now() - 60 * 60 * 1000).toISOString();

/** A service client whose connections are refused. */
function refusingClient(): Sql {
  const refuse = () => Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
  return Object.assign(refuse, { begin: refuse }) as unknown as Sql;
}

describe("launch switches in Admin > Settings", () => {
  it("reads the deploy values when nothing is set", async () => {
    expect(await launchSwitches({ fresh: true })).toEqual({
      repNoShowMode: "off",
      repNoShowModeSetting: "off",
      repNoShowSince: null,
      repNoShowSfTask: true,
      sfLeadOwnerSync: false,
      sfLeadIdMatch: false,
    });
  });

  it("refuses turning rep no-show checks on before REP_NO_SHOW_SINCE is set", async () => {
    const admin = await adminSession();
    await expect(setIntegrationSetting(admin, "REP_NO_SHOW_MODE", "record")).rejects.toThrow(SettingsError);
    await expect(setIntegrationSetting(admin, "REP_NO_SHOW_MODE", "record")).rejects.toThrow(/Check meetings that end after/);
    expect(await sql`select key from app.integration_settings`).toEqual([]);

    const since = recent();
    await setIntegrationSetting(admin, "REP_NO_SHOW_SINCE", since);
    await setIntegrationSetting(admin, "REP_NO_SHOW_MODE", "Record");
    const s = await launchSwitches({ fresh: true });
    expect(s.repNoShowMode).toBe("record");
    expect(s.repNoShowSince?.toISOString()).toBe(new Date(since).toISOString());
  });

  it("refuses removing REP_NO_SHOW_SINCE while the checks are on", async () => {
    const admin = await adminSession();
    await setIntegrationSetting(admin, "REP_NO_SHOW_SINCE", recent());
    await setIntegrationSetting(admin, "REP_NO_SHOW_MODE", "notify");
    await expect(removeIntegrationSetting(admin, "REP_NO_SHOW_SINCE")).rejects.toThrow(/Check meetings that end after/);
    await setIntegrationSetting(admin, "REP_NO_SHOW_MODE", "off");
    await removeIntegrationSetting(admin, "REP_NO_SHOW_SINCE");
    expect((await launchSwitches({ fresh: true })).repNoShowSince).toBeNull();
  });

  it("accepts REP_NO_SHOW_SINCE from Vercel when the panel has none", async () => {
    vi.stubEnv("REP_NO_SHOW_SINCE", recent());
    resetEnvCache();
    const admin = await adminSession();
    await setIntegrationSetting(admin, "REP_NO_SHOW_MODE", "record");
    expect((await launchSwitches({ fresh: true })).repNoShowMode).toBe("record");
  });

  it("writes value-free audit entries", async () => {
    const admin = await adminSession();
    await setIntegrationSetting(admin, "SF_LEAD_OWNER_SYNC", "on");
    const [entry] = await sql<{ action: string; after: Record<string, unknown> }[]>`
      select action, after from app.audit_log where entity_id = 'SF_LEAD_OWNER_SYNC'
    `;
    expect(entry).toEqual({ action: "settings.update", after: { key: "SF_LEAD_OWNER_SYNC", source: "panel", last4: null } });
  });

  it("reads the same values inside a transaction", async () => {
    const admin = await adminSession();
    await setIntegrationSetting(admin, "SF_LEAD_OWNER_SYNC", "on");
    await setIntegrationSetting(admin, "SF_LEAD_ID_MATCH", "on");
    await setIntegrationSetting(admin, "REP_NO_SHOW_SF_TASK", "off");
    const inTx = await serviceTx((tx) => launchSwitchesIn(tx));
    expect(inTx).toMatchObject({ sfLeadOwnerSync: true, sfLeadIdMatch: true, repNoShowSfTask: false, repNoShowMode: "off" });
    expect(await launchSwitches({ fresh: true })).toEqual(inTx);
  });

  it("throws instead of falling back to Vercel while Admin > Settings cannot be read on a cold instance", async () => {
    vi.stubEnv("SF_LEAD_OWNER_SYNC", "off");
    resetEnvCache();
    await sql`insert into app.integration_settings (key, is_secret, value_plain) values ('SF_LEAD_OWNER_SYNC', false, 'on')`;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    setServiceClient(refusingClient());
    try {
      await expect(launchSwitches()).rejects.toBeInstanceOf(IntegrationSettingUnavailableError);
    } finally {
      setServiceClient(sql);
      warn.mockRestore();
    }
    // Once a read succeeds, the panel value wins over Vercel's.
    expect((await launchSwitches({ fresh: true })).sfLeadOwnerSync).toBe(true);
  });

  it("refuses a non-admin's transaction, where the panel values cannot be read", async () => {
    vi.stubEnv("SF_LEAD_OWNER_SYNC", "on");
    resetEnvCache();
    // The panel's kill switch wins over Vercel.
    await sql`insert into app.integration_settings (key, is_secret, value_plain) values ('SF_LEAD_OWNER_SYNC', false, 'off')`;
    const admin = await makeUser(sql, { role: "admin" });
    const member = await makeUser(sql);
    expect((await withUser(admin.id, (tx) => launchSwitchesIn(tx))).sfLeadOwnerSync).toBe(false);
    // Row-level security hides app.integration_settings from non-admins: refuse instead of
    // silently reading the Vercel value.
    await expect(withUser(member.id, (tx) => launchSwitchesIn(tx))).rejects.toThrow(/service connection or an admin's transaction/);
  });
});
