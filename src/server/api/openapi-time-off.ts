import "server-only";
import { createTimeOffSchema, listTimeOffSchema } from "@/server/api/services/timeOff";
import { errors, idParam, json, ok, queryParams, type OpenApiPaths } from "@/server/api/openapi-helpers";

/**
 * OpenAPI paths of work package G (time off API, spec 5): GET and POST /time-off, DELETE
 * /time-off/{id}. Listed by src/server/api/openapi.ts.
 */
export function timeOffPaths(): OpenApiPaths {
  return {
    "/time-off": {
      get: {
        summary:
          "Current and upcoming time off, soonest first (admins). Returns { data: [block], page: { limit, offset, hasMore } }; times are UTC and timezone is the zone the block was entered in.",
        parameters: queryParams(listTimeOffSchema),
        responses: { "200": ok("Time off blocks"), ...errors },
      },
      post: {
        summary:
          "Add time off for an active person (admins). Dates (YYYY-MM-DD) and times (HH:MM) are read in the person's zone. Bookings inside the block are listed, not moved. A replay of an idempotencyKey answers 200 with replayed: true, or 409 idempotency_key_used once the block was deleted.",
        requestBody: json(createTimeOffSchema),
        responses: { "201": ok("Block and the bookings inside it"), "200": ok("Replayed request"), ...errors },
      },
    },
    "/time-off/{id}": {
      delete: {
        summary: "Delete a time off block (admins)",
        parameters: [idParam("id", "Time off")],
        responses: { "204": { description: "Deleted" }, ...errors },
      },
    },
  };
}
