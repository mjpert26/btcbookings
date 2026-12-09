import "server-only";
import { z } from "zod";
import { cancelBookingAsHost } from "@/server/booking/host-actions";
import { ApiError, forbidden, inCallerContext, notFound, type Caller } from "@/server/api/context";
import { launchApiError } from "@/server/api/errors";
import { getBooking, type BookingDetail } from "@/server/api/services/bookings";

/**
 * Cancel a booking through the REST API and MCP (POST /api/v1/bookings/{id}/cancel,
 * cancel_booking). After the start only admins may cancel, with a reason of at least 3
 * characters (spec 6.8): 409 reason_required without one. API keys are admin-only, so
 * "started" (403) is reached only below that gate.
 */
export async function cancelBooking(caller: Caller, id: string, reason: string | null): Promise<BookingDetail> {
  if (!z.uuid().safeParse(id).success) throw notFound("Booking");
  const r = (reason ?? "").trim().slice(0, 500) || null;
  const res = await inCallerContext(caller, () => cancelBookingAsHost(caller.user.id, id, r));
  if (!res.ok) {
    if (res.reason === "not_found") throw notFound("Booking");
    if (res.reason === "imported") throw new ApiError(409, "imported", "This booking was imported from Calendly. Cancel or reschedule it in Calendly.");
    if (res.reason === "started") throw forbidden("This meeting has started. Ask an admin to cancel it.");
    if (res.reason === "reason_required") throw launchApiError("reason_required");
    throw new ApiError(409, "not_cancellable", "This booking can no longer be cancelled.");
  }
  return getBooking(caller, id);
}
