import { describe, expect, it } from "vitest";
import type { SoftConflict } from "@/lib/host-swap";
import { canOverride, conflictsForViewer, firstHardBlock, forceReason, presentHostCheck } from "@/server/booking/swap-rules";

/**
 * How a host check is shown to its caller (spec 2.2, A3, A4, A26): team admins and other
 * non-managers see time off and out of office as "unavailable" without times; only admins may
 * force over them; MCP can never force.
 */

const BUSY: SoftConflict = { code: "outlook_busy", start: "2026-10-06T14:00:00.000Z", end: "2026-10-06T15:00:00.000Z", showAs: "busy" };
const OFF: SoftConflict = { code: "time_off", start: "2026-10-06T04:00:00.000Z", end: "2026-10-07T04:00:00.000Z" };
const OOF: SoftConflict = { code: "out_of_office", start: "2026-10-06T13:00:00.000Z", end: "2026-10-06T21:00:00.000Z" };
const HOURS: SoftConflict = { code: "outside_working_hours" };
const NOT_LIVE: SoftConflict = { code: "outlook_not_verified" };

describe("conflictsForViewer", () => {
  it("shows managers and admins every conflict with its times", () => {
    expect(conflictsForViewer([OFF, BUSY, OOF], { manager: true })).toEqual([OFF, BUSY, OOF]);
  });

  it("collapses time off and out of office into one unavailable, without times, for others", () => {
    const shown = conflictsForViewer([OFF, BUSY, OOF, HOURS], { manager: false });
    expect(shown).toEqual([{ code: "unavailable" }, BUSY, HOURS]);
    expect(JSON.stringify(shown)).not.toContain(OFF.start);
    expect(JSON.stringify(shown)).not.toContain("time_off");
  });
});

describe("canOverride", () => {
  it("lets admins override every kind on the web and the REST API", () => {
    for (const surface of ["web", "api"] as const) expect(canOverride([BUSY, OFF, OOF, HOURS, NOT_LIVE], "admin", surface)).toBe(true);
  });

  it("lets team admins override busy, not verified and working hours, not time off or out of office", () => {
    expect(canOverride([BUSY, HOURS, NOT_LIVE], "team_admin", "web")).toBe(true);
    expect(canOverride([BUSY, OFF], "team_admin", "web")).toBe(false);
    expect(canOverride([OOF], "team_admin", "web")).toBe(false);
    expect(canOverride([{ code: "unavailable" }], "team_admin", "web")).toBe(false);
  });

  it("never allows forcing on MCP or without a swap role", () => {
    expect(canOverride([BUSY], "admin", "mcp")).toBe(false);
    expect(canOverride([BUSY], null, "web")).toBe(false);
  });
});

describe("presentHostCheck", () => {
  it("is free only without hard blocks and conflicts, and then has nothing to force", () => {
    expect(presentHostCheck({ hardBlocks: [], conflicts: [], checkedLive: true }, { role: "admin", manager: true, surface: "web" })).toEqual({
      free: true,
      checkedLive: true,
      canForce: false,
      hardBlocks: [],
      conflicts: [],
    });
  });

  it("answers canForce per role and surface", () => {
    const raw = { hardBlocks: [], conflicts: [BUSY, OFF], checkedLive: true };
    expect(presentHostCheck(raw, { role: "admin", manager: true, surface: "web" })).toMatchObject({ free: false, canForce: true, conflicts: [BUSY, OFF] });
    expect(presentHostCheck(raw, { role: "admin", manager: true, surface: "mcp" })).toMatchObject({ canForce: false });
    expect(presentHostCheck(raw, { role: "team_admin", manager: false, surface: "web" })).toMatchObject({
      canForce: false,
      conflicts: [BUSY, { code: "unavailable" }],
    });
    // A team admin who is also a manager sees the times, and still cannot force them.
    expect(presentHostCheck(raw, { role: "team_admin", manager: true, surface: "web" })).toMatchObject({ canForce: false, conflicts: [BUSY, OFF] });
    expect(presentHostCheck({ ...raw, conflicts: [BUSY] }, { role: "team_admin", manager: false, surface: "api" })).toMatchObject({ canForce: true });
  });

  it("never lets a hard block be forced, and orders hard blocks", () => {
    const check = presentHostCheck(
      { hardBlocks: ["host_double_booked", "target_inactive", "imported", "host_double_booked"], conflicts: [BUSY], checkedLive: false },
      { role: "admin", manager: true, surface: "web" },
    );
    expect(check).toMatchObject({ free: false, canForce: false, checkedLive: false, hardBlocks: ["imported", "target_inactive", "host_double_booked"] });
  });
});

describe("firstHardBlock", () => {
  it("picks the booking's state before the target's and the double booking last", () => {
    expect(firstHardBlock(["host_double_booked", "target_no_calendar", "already_started"])).toBe("already_started");
    expect(firstHardBlock(["target_already_host", "host_not_on_booking"])).toBe("host_not_on_booking");
    expect(firstHardBlock([])).toBeNull();
  });
});

describe("forceReason", () => {
  it("accepts 3 to 500 characters after trimming", () => {
    expect(forceReason("  ok!  ")).toBe("ok!");
    expect(forceReason("x".repeat(500))).toHaveLength(500);
    expect(forceReason(" ab ")).toBeNull();
    expect(forceReason("x".repeat(501))).toBeNull();
    expect(forceReason(null)).toBeNull();
    expect(forceReason(undefined)).toBeNull();
  });
});
