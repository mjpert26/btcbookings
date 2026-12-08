import { apiRoute, readJsonBody } from "@/server/api/http";
import { clearRepNoShowApi } from "@/server/api/services/repNoShows";

export const dynamic = "force-dynamic";

type Ctx = RouteContext<"/api/v1/bookings/[id]/rep-no-show/clear">;

/** POST /api/v1/bookings/{id}/rep-no-show/clear { reason }: clears the rep no-show (admin keys). */
export const POST = apiRoute<Ctx>(async ({ req, caller, ctx }) => clearRepNoShowApi(caller, (await ctx.params).id, await readJsonBody(req)));
