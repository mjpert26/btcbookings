import { describe, expect, it } from "vitest";
import { inputJsonSchema, TOOLS } from "@/server/mcp/tools";
import { MERCHANT_NO_SHOW_TOOLS } from "@/server/mcp/tools-merchant-no-show";
import { WRITE } from "@/server/mcp/tool-def";

/** MCP tools of the merchant no-shows (spec 6.2, C9): two WRITE tools over the API service. */

const byName = (name: string) => MERCHANT_NO_SHOW_TOOLS.find((t) => t.name === name)!;
const BOOKING = "00000000-0000-4000-8000-000000000001";

describe("merchant no-show MCP tools", () => {
  it("are mark_merchant_no_show and undo_merchant_no_show, WRITE, listed in TOOLS", () => {
    expect(MERCHANT_NO_SHOW_TOOLS.map((t) => t.name)).toEqual(["mark_merchant_no_show", "undo_merchant_no_show"]);
    for (const t of MERCHANT_NO_SHOW_TOOLS) {
      expect(t.annotations).toEqual(WRITE);
      expect(t.capability).toBeUndefined();
      expect(TOOLS).toContain(t);
    }
  });

  it("take a booking id and an optional note or reason", () => {
    const mark = byName("mark_merchant_no_show");
    const undo = byName("undo_merchant_no_show");
    expect(inputJsonSchema(mark)).toMatchObject({ required: ["bookingId"], properties: { bookingId: { type: "string" }, note: { maxLength: 500 } } });
    expect(inputJsonSchema(undo)).toMatchObject({ required: ["bookingId"], properties: { bookingId: { type: "string" }, reason: { maxLength: 200 } } });
    expect(mark.input.safeParse({ bookingId: BOOKING }).success).toBe(true);
    expect(mark.input.safeParse({ bookingId: BOOKING, note: "x".repeat(501) }).success).toBe(false);
    expect(mark.input.safeParse({ bookingId: "nope" }).success).toBe(false);
    expect(undo.input.safeParse({ bookingId: BOOKING, reason: "Joined late" }).success).toBe(true);
    expect(undo.input.safeParse({ bookingId: BOOKING, reason: "x".repeat(201) }).success).toBe(false);
  });
});
