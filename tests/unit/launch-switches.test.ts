import { describe, expect, it } from "vitest";
import { launchSwitchProblem, parseLaunchSwitches } from "@/server/settings/switches";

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
