import { apiRoute, queryObject } from "@/server/api/http";
import { hostAvailability } from "@/server/api/services/hostSwap";

export const dynamic = "force-dynamic";

type Ctx = RouteContext<"/api/v1/bookings/[id]/host-availability">;

/**
 * GET /api/v1/bookings/{id}/host-availability?userId=&fromUserId=: whether that user could take
 * the booking (spec 2.6). Read-only; same permission as the swap. Answers { data: HostCheck }.
 */
export const GET = apiRoute<Ctx>(async ({ req, caller, ctx }) => hostAvailability(caller, (await ctx.params).id, queryObject(req)));
