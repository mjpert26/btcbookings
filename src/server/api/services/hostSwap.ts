import "server-only";
import { z } from "zod";
import { inCallerContext, invalid, type Caller } from "@/server/api/context";
import { launchApiError } from "@/server/api/errors";
import { getBooking, type BookingDetail } from "@/server/api/services/bookings";
import { checkHostAvailability, swapBookingHost, SwapError, type SwapActor } from "@/server/booking/swap";
import type { HostCheck, Reassignment } from "@/lib/host-swap";

/**
 * Host swap for the REST API and MCP (spec 2.6): POST /api/v1/bookings/{id}/reassign and
 * GET /api/v1/bookings/{id}/host-availability, and the MCP tools reassign_booking_host and
 * check_host_availability. Both act as the caller (admin keys only, through apiRoute and the
 * MCP gate); writes run in inCallerContext so audit entries record via api or mcp. Refusals
 * become the errors of SWAP_ERROR_STATUS (src/lib/host-swap.ts).
 */

const uuid = z.uuid();

/** The swap request without the forcing fields (the MCP tool's input, which cannot force). */
export const reassignBaseSchema = z.object({
  toUserId: uuid.describe("User id of the new host"),
  fromUserId: uuid
    .nullish()
    .describe("User id of the host to replace. Required when the booking has more than one active host."),
  idempotencyKey: z
    .string()
    .min(8)
    .max(200)
    .optional()
    .describe("Optional key (8 to 200 characters). Repeating it returns the first result instead of swapping again."),
});

export const reassignSchema = reassignBaseSchema
  .extend({
    force: z.boolean().optional().describe("Assign anyway over the soft conflicts this caller may override. Needs a reason."),
    reason: z
      .string()
      .trim()
      .min(3)
      .max(500)
      .nullish()
      .describe("Required with force: why the conflicts are overridden (3 to 500 characters). Visible to admins only."),
  })
  .refine((v) => !v.force || !!v.reason, { path: ["reason"], message: "A reason of 3 to 500 characters is required with force." });

export const hostAvailabilityQuerySchema = z.object({
  userId: uuid.describe("User id of the host to check"),
  fromUserId: uuid.optional().describe("User id of the host to replace. Required when the booking has more than one active host."),
});

function actorOf(caller: Caller): SwapActor {
  return { user: caller.user, surface: caller.via };
}

function mapSwapError(err: unknown): never {
  if (err instanceof SwapError) throw launchApiError(err.code, err.details, err.message);
  throw err;
}

/** POST /bookings/{id}/reassign and reassign_booking_host: { booking, reassignment }. */
export async function reassignBookingHost(caller: Caller, id: string, raw: unknown): Promise<{ booking: BookingDetail; reassignment: Reassignment }> {
  if (!uuid.safeParse(id).success) throw launchApiError("not_found");
  const parsed = reassignSchema.safeParse(raw);
  if (!parsed.success) throw invalid(parsed.error);
  const v = parsed.data;
  let reassignment: Reassignment;
  try {
    reassignment = await inCallerContext(caller, () =>
      swapBookingHost(actorOf(caller), {
        bookingId: id,
        toUserId: v.toUserId,
        fromUserId: v.fromUserId ?? null,
        force: v.force === true,
        reason: v.reason ?? null,
        idempotencyKey: v.idempotencyKey ?? null,
      }),
    );
  } catch (err) {
    mapSwapError(err);
  }
  return { booking: await getBooking(caller, id), reassignment };
}

/** GET /bookings/{id}/host-availability and check_host_availability: the target's HostCheck. */
export async function hostAvailability(caller: Caller, id: string, query: unknown): Promise<HostCheck> {
  if (!uuid.safeParse(id).success) throw launchApiError("not_found");
  const parsed = hostAvailabilityQuerySchema.safeParse(query);
  if (!parsed.success) throw invalid(parsed.error);
  try {
    return await checkHostAvailability(actorOf(caller), { bookingId: id, toUserId: parsed.data.userId, fromUserId: parsed.data.fromUserId ?? null });
  } catch (err) {
    mapSwapError(err);
  }
}
