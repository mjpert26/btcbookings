import { describe, expect, it, vi } from "vitest";
import { IntegrationSettingUnavailableError, integrationSettings, type IntegrationConfig } from "@/server/settings/integrations";
import { MANAGED_KEYS, type ManagedKey } from "@/server/settings/keys";
import { launchSwitches, launchSwitchProblem, parseLaunchSwitches } from "@/server/settings/switches";

vi.mock("@/server/settings/integrations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/settings/integrations")>()),
  integrationSettings: vi.fn(),
}));

/** A resolved configuration with only the given values set. */
function config(values: Partial<Record<ManagedKey, string>>, unavailable: readonly ManagedKey[] = []): IntegrationConfig {
  const base = Object.fromEntries(MANAGED_KEYS.map((k) => [k, undefined])) as Record<ManagedKey, string | undefined>;
  return { ...base, EMAIL_FROM: "BTC <noreply@example.com>", ...values, unavailable } as IntegrationConfig;
}

describe("parseLaunchSwitches", () => {
  it("gives the deploy values when nothing is set", () => {
    expect(parseLaunchSwitches({})).toEqual({
      repNoShowMode: "off",
      repNoShowModeSetting: "off",
      repNoShowSince: null,
      repNoShowSfTask: true,
      sfLeadOwnerSync: false,
      sfLeadIdMatch: false,
    });
  });

  it("reads the values in any case", () => {
    const s = parseLaunchSwitches({
      REP_NO_SHOW_MODE: "Notify",
      REP_NO_SHOW_SINCE: "2026-12-10T03:00:00Z",
      REP_NO_SHOW_SF_TASK: "OFF",
      SF_LEAD_OWNER_SYNC: "on",
      SF_LEAD_ID_MATCH: " ON ",
    });
    expect(s).toEqual({
      repNoShowMode: "notify",
      repNoShowModeSetting: "notify",
      repNoShowSince: new Date("2026-12-10T03:00:00Z"),
      repNoShowSfTask: false,
      sfLeadOwnerSync: true,
      sfLeadIdMatch: true,
    });
  });

  it("keeps rep no-show checks off without a valid REP_NO_SHOW_SINCE", () => {
    expect(parseLaunchSwitches({ REP_NO_SHOW_MODE: "record" })).toMatchObject({ repNoShowMode: "off", repNoShowModeSetting: "record" });
    expect(parseLaunchSwitches({ REP_NO_SHOW_MODE: "record", REP_NO_SHOW_SINCE: "soon" })).toMatchObject({ repNoShowMode: "off", repNoShowSince: null });
  });

  it("treats unknown values as the deploy values", () => {
    expect(parseLaunchSwitches({ REP_NO_SHOW_MODE: "loud", SF_LEAD_OWNER_SYNC: "maybe", REP_NO_SHOW_SF_TASK: "" })).toMatchObject({
      repNoShowModeSetting: "off",
      sfLeadOwnerSync: false,
      repNoShowSfTask: true,
    });
  });
});

describe("launchSwitchProblem", () => {
  it("requires REP_NO_SHOW_SINCE while the mode is not off", () => {
    expect(launchSwitchProblem({ REP_NO_SHOW_MODE: "record" })).toMatch(/Check meetings that end after/);
    expect(launchSwitchProblem({ REP_NO_SHOW_MODE: "notify", REP_NO_SHOW_SINCE: null })).toMatch(/Check meetings that end after/);
    expect(launchSwitchProblem({ REP_NO_SHOW_MODE: "record", REP_NO_SHOW_SINCE: "2026-12-10T03:00:00Z" })).toBeNull();
    expect(launchSwitchProblem({ REP_NO_SHOW_MODE: "off" })).toBeNull();
    expect(launchSwitchProblem({})).toBeNull();
  });
});

describe("launchSwitches", () => {
  it("resolves the switches when Admin > Settings could be read", async () => {
    // A secret that does not decrypt does not make the plain switch values unreliable.
    vi.mocked(integrationSettings).mockResolvedValueOnce(config({ SF_LEAD_OWNER_SYNC: "on", REP_NO_SHOW_SF_TASK: "off" }, ["SLACK_BOT_TOKEN"]));
    expect(await launchSwitches()).toMatchObject({ sfLeadOwnerSync: true, repNoShowSfTask: false, repNoShowMode: "off" });
  });

  it("throws on an instance where no read of Admin > Settings has succeeded yet", async () => {
    // The panel value would win over Vercel's, so neither the Vercel value nor the default is a
    // reliable answer: a panel "off" for the Task must not read as the default "on", and a
    // panel "on" for owner sync must not read as "off".
    vi.mocked(integrationSettings).mockResolvedValueOnce(config({ REP_NO_SHOW_SF_TASK: "on" }, MANAGED_KEYS));
    const err = await launchSwitches().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IntegrationSettingUnavailableError);
    expect((err as IntegrationSettingUnavailableError).key).toBe("REP_NO_SHOW_MODE");

    vi.mocked(integrationSettings).mockResolvedValueOnce(config({}, ["SF_LEAD_OWNER_SYNC"]));
    await expect(launchSwitches()).rejects.toMatchObject({ name: "IntegrationSettingUnavailableError", key: "SF_LEAD_OWNER_SYNC" });
  });
});
