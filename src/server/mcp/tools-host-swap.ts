import "server-only";
import { z } from "zod";
import { DESTRUCTIVE, id, READ, tool, type ToolDef } from "@/server/mcp/tool-def";
import { hostAvailability, hostAvailabilityQuerySchema, reassignBaseSchema, reassignBookingHost } from "@/server/api/services/hostSwap";

/**
 * MCP tools of work package B (host swap): reassign_booking_host (DESTRUCTIVE, openWorldHint,
 * no force or reason in its schema) and check_host_availability (READ). Listed by
 * src/server/mcp/tools.ts; define each with tool() from src/server/mcp/tool-def.ts.
 */
export const HOST_SWAP_TOOLS: ToolDef[] = [
  tool({
    name: "reassign_booking_host",
    title: "Change a booking's host",
    description:
      "Replaces one host of a future booking with another active user who has Outlook connected (admins). The new host must be free at the booking's time: " +
      "if they are busy in Outlook, on time off, out of office or outside their working hours, the call fails with host_unavailable and its conflicts. " +
      "This tool cannot assign anyway; a person can do that on the booking page. The merchant gets a new Outlook invitation from the new host and the " +
      "earlier one is cancelled, both hosts are emailed, and the Salesforce Lead owner may change. Use check_host_availability first.",
    input: z.object({ bookingId: id("Booking"), ...reassignBaseSchema.shape }),
    annotations: { ...DESTRUCTIVE, openWorldHint: true },
    run: (caller, args) => {
      const { bookingId, ...request } = args;
      return reassignBookingHost(caller, bookingId, request);
    },
  }),
  tool({
    name: "check_host_availability",
    title: "Check a host's availability for a booking",
    description:
      "Checks whether a user could take over a booking: hard blocks (for example another BTC Scheduler meeting at that time) and conflicts " +
      "(Outlook busy, time off, out of office, outside working hours, Outlook not checked live). Changes nothing.",
    input: z.object({ bookingId: id("Booking"), ...hostAvailabilityQuerySchema.shape }),
    annotations: READ,
    run: (caller, args) => hostAvailability(caller, args.bookingId, { userId: args.userId, fromUserId: args.fromUserId }),
  }),
];
