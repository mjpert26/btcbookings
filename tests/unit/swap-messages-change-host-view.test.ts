import { describe, expect, it } from "vitest";
import { changeHostView, type HeldCheck } from "@/app/(app)/bookings/[id]/change-host-view";
import type { ChangeHostCheck } from "@/app/(app)/bookings/[id]/change-host-actions";

/**
 * What the Change host dialog offers after "Check availability" (spec 2.7). A result counts only
 * for the host to replace and the new host it was run for, so an answer that arrives after the
 * user picked someone else never offers "Change host" or "Assign anyway" for the new choice.
 */

const ANN = "00000000-0000-4000-8000-00000000000a";
const ANA = "00000000-0000-4000-8000-00000000000b";
const CARLA = "00000000-0000-4000-8000-00000000000c";

const checked = (over: Partial<Extract<ChangeHostCheck, { status: "checked" }>> = {}): ChangeHostCheck => ({
  status: "checked",
  free: true,
  canForce: true,
  checkedLive: true,
  hardBlocks: [],
  conflicts: [],
  newHostName: "Ana Lopez",
  notes: [],
  forcedNote: "",
  ...over,
});

const held = (result: ChangeHostCheck, toUserId = ANA, fromUserId = ANN): HeldCheck => ({ fromUserId, toUserId, result });

describe("changeHostView", () => {
  it("offers nothing before a check", () => {
    expect(changeHostView(null, ANN, ANA)).toEqual({ result: null, checked: null, blocked: false, free: false, forceable: false });
  });

  it("offers Change host when the chosen person is free", () => {
    const view = changeHostView(held(checked()), ANN, ANA);
    expect(view).toMatchObject({ blocked: false, free: true, forceable: false });
    expect(view.checked?.newHostName).toBe("Ana Lopez");
  });

  it("offers Assign anyway only when every conflict may be overridden", () => {
    const busy = { free: false, conflicts: ["Busy in Outlook"] };
    expect(changeHostView(held(checked({ ...busy, canForce: true })), ANN, ANA)).toMatchObject({ free: false, forceable: true });
    expect(changeHostView(held(checked({ ...busy, canForce: false })), ANN, ANA)).toMatchObject({ free: false, forceable: false });
  });

  it("offers neither button over a hard block", () => {
    const view = changeHostView(held(checked({ free: false, canForce: true, hardBlocks: ["This person's account is deactivated."] })), ANN, ANA);
    expect(view).toMatchObject({ blocked: true, free: false, forceable: false });
  });

  it("ignores a result run for another new host", () => {
    // Ana's answer arrives after the user switched the new host to Carla.
    const late = held(checked({ free: false, canForce: true, conflicts: ["Busy in Outlook"] }), ANA);
    expect(changeHostView(late, ANN, CARLA)).toEqual({ result: null, checked: null, blocked: false, free: false, forceable: false });
    expect(changeHostView(held(checked(), ANA), ANN, CARLA)).toMatchObject({ result: null, free: false });
  });

  it("ignores a result run for another host to replace", () => {
    expect(changeHostView(held(checked(), ANA, ANN), CARLA, ANA)).toMatchObject({ result: null, free: false, forceable: false });
  });

  it("ignores an error run for other choices, and shows one run for these", () => {
    const error: ChangeHostCheck = { status: "error", message: "Availability could not be checked. Try again." };
    expect(changeHostView(held(error, ANA), ANN, CARLA).result).toBeNull();
    expect(changeHostView(held(error, ANA), ANN, ANA)).toEqual({ result: error, checked: null, blocked: false, free: false, forceable: false });
  });
});
