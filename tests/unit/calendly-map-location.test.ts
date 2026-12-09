import { describe, expect, it } from "vitest";
import { mapLocation } from "@/server/import/calendly/map";

describe("mapLocation", () => {
  it("maps an event type with no location to a phone call that needs the invitee phone", () => {
    const expected = { type: "phone", detail: null, needsPhone: true };
    expect(mapLocation(undefined)).toEqual(expected);
    expect(mapLocation([])).toEqual(expected);
    expect(mapLocation(undefined, "es")).toEqual(expected);
  });

  it("keeps the other mappings", () => {
    expect(mapLocation([{ kind: "microsoft_teams_conference" }])).toEqual({ type: "teams", detail: null, needsPhone: false });
    expect(mapLocation([{ kind: "outbound_call" }])).toEqual({ type: "phone", detail: null, needsPhone: true });
    expect(mapLocation([{ kind: "inbound_call", phone_number: "+1 305 555 0100" }])).toEqual({
      type: "phone",
      detail: "Call +1 305 555 0100",
      needsPhone: false,
    });
    expect(mapLocation([{ kind: "physical", location: "1 Main St" }])).toEqual({ type: "in_person", detail: "1 Main St", needsPhone: false });
    expect(mapLocation([{ kind: "custom", location: "Zoom link" }])).toEqual({ type: "custom", detail: "Zoom link", needsPhone: false });
  });
});
