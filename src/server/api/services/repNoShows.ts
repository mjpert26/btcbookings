import "server-only";
import { z } from "zod";
import { codePointLength } from "@/lib/code-points";
import { asCaller, inCallerContext, invalid, type Caller } from "@/server/api/context";
import { launchApiError } from "@/server/api/errors";
import { CLEAR_REASON_MESSAGE, clearRepNoShow, RepNoShowActionError } from "@/server/no-shows/rep-actions";
import { EMPTY_NO_SHOW_INFO, loadBookingNoShows, type BookingNoShows } from "@/server/no-shows/summary";

/**
 * Rep no-shows through the REST API and MCP (spec 6.5): POST /api/v1/bookings/{id}/rep-no-show/clear
 * and the clear_rep_no_show tool. Admin keys only (the API is admin-only, and the database
 * function refuses everyone else). Keep is web only.
 *
 * Answers 200 { noShows } (read under the caller's row-level security; never the Task Id), 400
 * invalid_request, 404 not_found, 409 not_recorded.
 */

export const clearRepNoShowSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .refine((v) => codePointLength(v) >= 3 && codePointLength(v) <= 500, CLEAR_REASON_MESSAGE)
      .describe("Why the rep no-show is cleared (3 to 500 characters). Shown with the cleared record and kept in the audit log."),
  })
  .strict();

export async function clearRepNoShowApi(caller: Caller, id: string, raw: unknown): Promise<{ noShows: BookingNoShows }> {
  if (!z.uuid().safeParse(id).success) throw launchApiError("not_found", undefined, "Booking not found.");
  const parsed = clearRepNoShowSchema.safeParse(raw ?? {});
  if (!parsed.success) throw invalid(parsed.error);
  try {
    await inCallerContext(caller, () => clearRepNoShow(caller.user, id, parsed.data.reason));
  } catch (err) {
    if (err instanceof RepNoShowActionError) throw launchApiError(err.code, undefined, err.message);
    throw err;
  }
  const info = await asCaller(caller, (tx) => loadBookingNoShows(tx, [id]));
  return { noShows: (info.get(id) ?? EMPTY_NO_SHOW_INFO).noShows };
}
