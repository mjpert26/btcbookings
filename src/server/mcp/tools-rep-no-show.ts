import "server-only";
import { z } from "zod";
import { DESTRUCTIVE, id, tool, type ToolDef } from "@/server/mcp/tool-def";
import { clearRepNoShowApi, clearRepNoShowSchema } from "@/server/api/services/repNoShows";

/**
 * MCP tools of work package I (rep no-shows): clear_rep_no_show (DESTRUCTIVE). Listed by
 * src/server/mcp/tools.ts. Open world: clearing a notify-mode record renames its Salesforce Task
 * and sends the booking.rep_no_show_cleared webhook.
 */
export const REP_NO_SHOW_TOOLS: ToolDef[] = [
  tool({
    name: "clear_rep_no_show",
    title: "Clear a rep no-show",
    description:
      "Clears the rep no-show recorded on a booking, with a reason of 3 to 500 characters. Admins only. The record stays visible as cleared with the reason; for a notify-mode record the Salesforce Task is renamed \"(cleared)\". Returns the booking's no-shows.",
    input: z.object({ bookingId: id("Booking"), reason: clearRepNoShowSchema.shape.reason }),
    annotations: { ...DESTRUCTIVE, openWorldHint: true },
    run: (caller, args) => clearRepNoShowApi(caller, args.bookingId, { reason: args.reason }),
  }),
];
