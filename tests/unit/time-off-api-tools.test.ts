import { describe, expect, it } from "vitest";
import { inputJsonSchema, TOOLS } from "@/server/mcp/tools";
import { TIME_OFF_TOOLS } from "@/server/mcp/tools-time-off";
import { DESTRUCTIVE, READ, WRITE } from "@/server/mcp/tool-def";

/** MCP tools of the time off API (spec 5, contract C9). */

const byName = (name: string) => TIME_OFF_TOOLS.find((t) => t.name === name);

describe("time off MCP tools", () => {
  it("are list_time_off (READ), add_time_off (WRITE) and remove_time_off (DESTRUCTIVE), listed by TOOLS", () => {
    expect(TIME_OFF_TOOLS.map((t) => t.name)).toEqual(["list_time_off", "add_time_off", "remove_time_off"]);
    for (const t of TIME_OFF_TOOLS) expect(TOOLS).toContain(t);
    expect(byName("list_time_off")!.annotations).toEqual(READ);
    expect(byName("add_time_off")!.annotations).toEqual(WRITE);
    expect(byName("remove_time_off")!.annotations).toEqual(DESTRUCTIVE);
  });

  it("need the time off capabilities", () => {
    expect(byName("list_time_off")!.capability).toBe("time_off.read_all");
    expect(byName("add_time_off")!.capability).toBe("time_off.manage_all");
    expect(byName("remove_time_off")!.capability).toBe("time_off.manage_all");
  });

  it("take the REST inputs", () => {
    const list = inputJsonSchema(byName("list_time_off")!) as { properties: Record<string, unknown>; required?: string[] };
    expect(Object.keys(list.properties).sort()).toEqual(["limit", "offset", "userId"]);
    expect(list.required ?? []).toEqual([]);

    const add = inputJsonSchema(byName("add_time_off")!) as { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
    expect(Object.keys(add.properties).sort()).toEqual(["allDay", "endDate", "endTime", "idempotencyKey", "note", "startDate", "startTime", "userId"]);
    expect(add.required.sort()).toEqual(["allDay", "startDate", "userId"]);
    expect(add.additionalProperties).toBe(false);

    const remove = inputJsonSchema(byName("remove_time_off")!) as { properties: Record<string, unknown>; required: string[] };
    expect(Object.keys(remove.properties)).toEqual(["timeOffId"]);
    expect(remove.required).toEqual(["timeOffId"]);
    expect(byName("remove_time_off")!.input.safeParse({ timeOffId: "nope" }).success).toBe(false);
  });

  it("describe the zone the dates and times are read in", () => {
    expect(byName("add_time_off")!.description).toMatch(/zone/);
  });
});
