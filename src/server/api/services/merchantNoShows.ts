import "server-only";
import { z } from "zod";
import { codePointLength } from "@/lib/code-points";
import { inCallerContext, invalid, notFound, type Caller } from "@/server/api/context";
import { launchApiError } from "@/server/api/errors";
import { markMerchantNoShow, MerchantNoShowError, undoMerchantNoShow, type MerchantNoShowActor } from "@/server/no-shows/service";
import type { BookingNoShows } from "@/server/no-shows/summary";

/**
 * REST and MCP merchant no-shows (spec 6.2): POST and DELETE
 * /api/v1/bookings/{id}/merchant-no-show, mark_merchant_no_show and undo_merchant_no_show. They
 * run the no-show service as the caller, with the channel on the audit entries.
 */

export const markMerchantNoShowSchema = z.object({
  note: z.string().trim().refine((v) => codePointLength(v) <= 500, "The note can be at most 500 characters.").nullish().describe("Optional note, at most 500 characters. Never sent in webhooks."),
});

export const undoMerchantNoShowSchema = z.object({
  reason: z.string().trim().max(200, "The reason can be at most 200 characters.").nullish().describe("Optional reason, at most 200 characters."),
});

function actorOf(caller: Caller): MerchantNoShowActor {
  return { user: caller.user, surface: caller.via === "mcp" ? "mcp" : "api" };
}

async function run<T>(caller: Caller, fn: () => Promise<T>): Promise<T> {
  try {
    return await inCallerContext(caller, fn);
  } catch (err) {
    if (err instanceof MerchantNoShowError) throw err.code === "not_found" ? notFound("Booking") : launchApiError(err.code);
    throw err;
  }
}

export async function markMerchantNoShowApi(caller: Caller, id: string, raw: unknown): Promise<{ noShows: BookingNoShows; created: boolean }> {
  const parsed = markMerchantNoShowSchema.safeParse(raw ?? {});
  if (!parsed.success) throw invalid(parsed.error);
  const res = await run(caller, () => markMerchantNoShow(actorOf(caller), id, parsed.data.note ?? null));
  return { noShows: res.noShows, created: res.created };
}

export async function undoMerchantNoShowApi(caller: Caller, id: string, raw: unknown): Promise<{ noShows: BookingNoShows }> {
  const parsed = undoMerchantNoShowSchema.safeParse(raw ?? {});
  if (!parsed.success) throw invalid(parsed.error);
  const res = await run(caller, () => undoMerchantNoShow(actorOf(caller), id, parsed.data.reason ?? null));
  return { noShows: res.noShows };
}
