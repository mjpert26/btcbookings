import { apiRoute, readJsonBody } from "@/server/api/http";
import { reassignBookingHost } from "@/server/api/services/hostSwap";

export const dynamic = "force-dynamic";

type Ctx = RouteContext<"/api/v1/bookings/[id]/reassign">;

/**
 * POST /api/v1/bookings/{id}/reassign { toUserId, fromUserId?, force?, reason?, idempotencyKey? }:
 * changes one host of a booking (spec 2.6). Answers { data: { booking, reassignment } }.
 */
export const POST = apiRoute<Ctx>(async ({ req, caller, ctx }) => reassignBookingHost(caller, (await ctx.params).id, await readJsonBody(req)));
