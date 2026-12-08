import "server-only";
import { z } from "zod";
import { id, tool, WRITE, type ToolDef } from "@/server/mcp/tool-def";
import { markMerchantNoShowApi, undoMerchantNoShowApi } from "@/server/api/services/merchantNoShows";

/**
 * MCP tools of work package H (merchant no-shows): mark_merchant_no_show and
 * undo_merchant_no_show (WRITE). Listed by src/server/mcp/tools.ts. They run the same service as
 * POST and DELETE /api/v1/bookings/{id}/merchant-no-show.
 */
export const MERCHANT_NO_SHOW_TOOLS: ToolDef[] = [
  tool({
    name: "mark_merchant_no_show",
    title: "Mark merchant no-show",
    description:
      "Records that the merchant (invitee) did not join a meeting that has started. Active hosts may mark from the start until 7 days after the end, admins any time. Marking again returns the existing mark with created: false. Nothing is sent to the merchant, Salesforce or Slack.",
    input: z.object({ bookingId: id("Booking"), note: z.string().max(500).optional().describe("Optional note, at most 500 characters") }),
    annotations: WRITE,
    run: (caller, args) => markMerchantNoShowApi(caller, args.bookingId, { note: args.note }),
  }),
  tool({
    name: "undo_merchant_no_show",
    title: "Undo merchant no-show",
    description: "Removes the merchant no-show mark from a booking (same people and times as marking). Fails with not_marked when nothing is marked.",
    input: z.object({ bookingId: id("Booking"), reason: z.string().max(200).optional().describe("Optional reason, at most 200 characters") }),
    annotations: WRITE,
    run: (caller, args) => undoMerchantNoShowApi(caller, args.bookingId, { reason: args.reason }),
  }),
];
