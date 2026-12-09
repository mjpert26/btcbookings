import { apiRoute, queryObject, readJsonBody } from "@/server/api/http";
import { markMerchantNoShowApi, undoMerchantNoShowApi } from "@/server/api/services/merchantNoShows";

export const dynamic = "force-dynamic";

type Ctx = RouteContext<"/api/v1/bookings/[id]/merchant-no-show">;

/** POST /api/v1/bookings/{id}/merchant-no-show { note? }: marks the merchant as a no-show. */
export const POST = apiRoute<Ctx>(async ({ req, caller, ctx }) => markMerchantNoShowApi(caller, (await ctx.params).id, await readJsonBody(req)));

/** DELETE /api/v1/bookings/{id}/merchant-no-show?reason=: undoes the merchant no-show. */
export const DELETE = apiRoute<Ctx>(async ({ req, caller, ctx }) => undoMerchantNoShowApi(caller, (await ctx.params).id, queryObject(req)));
