import "server-only";
import { errors, idParam, json, ok, queryParams, type OpenApiPaths } from "@/server/api/openapi-helpers";
import { markMerchantNoShowSchema, undoMerchantNoShowSchema } from "@/server/api/services/merchantNoShows";

/**
 * OpenAPI paths of work package H: POST and DELETE /bookings/{id}/merchant-no-show. Listed by
 * src/server/api/openapi.ts.
 */
export function merchantNoShowPaths(): OpenApiPaths {
  return {
    "/bookings/{id}/merchant-no-show": {
      post: {
        summary:
          "Mark the merchant as a no-show (active hosts from the start until 7 days after the end, admins any time). Returns { noShows, created }; a repeated mark returns created: false. 409 not_started, not_live, imported.",
        parameters: [idParam("id", "Booking")],
        requestBody: json(markMerchantNoShowSchema),
        responses: { "200": ok("The booking's no-shows and whether a mark was created"), ...errors },
      },
      delete: {
        summary: "Undo the merchant no-show. Returns { noShows }. 409 not_marked when none is marked.",
        parameters: [idParam("id", "Booking"), ...queryParams(undoMerchantNoShowSchema)],
        responses: { "200": ok("The booking's no-shows"), ...errors },
      },
    },
  };
}
