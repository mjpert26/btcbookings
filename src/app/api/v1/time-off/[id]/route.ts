import { apiRoute } from "@/server/api/http";
import { deleteTimeOffApi } from "@/server/api/services/timeOff";

export const dynamic = "force-dynamic";

type Ctx = RouteContext<"/api/v1/time-off/[id]">;

/** DELETE /api/v1/time-off/{id}: deletes a block (204). */
export const DELETE = apiRoute<Ctx>(async ({ caller, ctx }) => {
  await deleteTimeOffApi(caller, (await ctx.params).id);
});
