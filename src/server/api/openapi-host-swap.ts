import "server-only";
import { errors, idParam, json, ok, queryParams, type OpenApiPaths } from "@/server/api/openapi-helpers";
import { hostAvailabilityQuerySchema, reassignSchema } from "@/server/api/services/hostSwap";

/**
 * OpenAPI paths of work package B: POST /bookings/{id}/reassign and
 * GET /bookings/{id}/host-availability. Listed by src/server/api/openapi.ts.
 */
export function hostSwapPaths(): OpenApiPaths {
  const query = queryParams(hostAvailabilityQuerySchema).map((p) => (p.name === "userId" ? { ...p, required: true } : p));
  return {
    "/bookings/{id}/reassign": {
      post: {
        summary:
          "Change one host of a future booking (admins). The new host must be free; force with a reason assigns anyway over the conflicts the caller may " +
          "override. The merchant gets a new Outlook invitation and both hosts are emailed. Errors: from_required, host_unavailable (details: checkedLive, " +
          "conflicts, canForce), the hard blocks, idempotency_conflict.",
        parameters: [idParam("id", "Booking")],
        requestBody: json(reassignSchema),
        responses: { "200": ok("{ booking, reassignment }"), ...errors },
      },
    },
    "/bookings/{id}/host-availability": {
      get: {
        summary: "Whether a user could take over a booking: hard blocks and conflicts (read-only; same permission as the swap)",
        parameters: [idParam("id", "Booking"), ...query],
        responses: { "200": ok("HostCheck"), ...errors },
      },
    },
  };
}
