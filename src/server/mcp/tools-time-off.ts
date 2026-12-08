import "server-only";
import { z } from "zod";
import { DESTRUCTIVE, id, READ, tool, WRITE, type ToolDef } from "@/server/mcp/tool-def";
import { createTimeOffApi, createTimeOffSchema, deleteTimeOffApi, listTimeOffApi, listTimeOffSchema } from "@/server/api/services/timeOff";

/**
 * MCP tools of work package G (time off API, spec 5): list_time_off (READ), add_time_off (WRITE)
 * and remove_time_off (DESTRUCTIVE). Listed by src/server/mcp/tools.ts. They call the same
 * services as /api/v1/time-off, so the rules, limits and audit (via "mcp") are the same.
 */
export const TIME_OFF_TOOLS: ToolDef[] = [
  tool({
    name: "list_time_off",
    title: "List time off",
    description:
      "Lists current and upcoming time off, soonest first, optionally for one person (userId). Times are ISO 8601 in UTC; timezone is the zone the block was entered in. Returns { data, page: { limit, offset, hasMore } }.",
    input: listTimeOffSchema.partial({ limit: true, offset: true }),
    capability: "time_off.read_all",
    annotations: READ,
    run: (caller, args) => listTimeOffApi(caller, args),
  }),
  tool({
    name: "add_time_off",
    title: "Add time off",
    description:
      "Adds time off for an active person (admins only): whole days (allDay: true, startDate and optional endDate) or a time window (allDay: false with startTime and endTime). Dates (YYYY-MM-DD) and times (HH:MM) are read in the person's zone. The person becomes unavailable on every booking page they host; existing bookings inside the block are listed, not moved. Pass idempotencyKey to make retries safe.",
    input: createTimeOffSchema,
    capability: "time_off.manage_all",
    annotations: WRITE,
    run: (caller, args) => createTimeOffApi(caller, args),
  }),
  tool({
    name: "remove_time_off",
    title: "Remove time off",
    description: "Deletes a time off block (admins only). The person's open times return on their booking pages.",
    input: z.object({ timeOffId: id("Time off") }),
    capability: "time_off.manage_all",
    annotations: DESTRUCTIVE,
    run: async (caller, args) => {
      await deleteTimeOffApi(caller, args.timeOffId);
      return { removed: true };
    },
  }),
];
