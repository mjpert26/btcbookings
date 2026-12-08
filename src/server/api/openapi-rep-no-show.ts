import "server-only";
import { errors, idParam, json, ok, type OpenApiPaths } from "@/server/api/openapi-helpers";
import { clearRepNoShowSchema } from "@/server/api/services/repNoShows";

/**
 * OpenAPI paths of work package I: POST /bookings/{id}/rep-no-show/clear. Listed by
 * src/server/api/openapi.ts.
 */
export function repNoShowPaths(): OpenApiPaths {
  return {
    "/bookings/{id}/rep-no-show/clear": {
      post: {
        summary: "Clear the rep no-show recorded on a booking (admins; 409 not_recorded when there is none)",
        parameters: [idParam("id", "Booking")],
        requestBody: json(clearRepNoShowSchema),
        responses: { "200": ok("The booking's no-shows: { noShows }"), ...errors },
      },
    },
  };
}
