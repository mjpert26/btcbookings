import { apiRoute, queryObject, readJsonBody } from "@/server/api/http";
import { createTimeOffApi, listTimeOffApi } from "@/server/api/services/timeOff";

export const dynamic = "force-dynamic";

/** GET /api/v1/time-off?userId=&limit=&offset=: blocks that have not ended, soonest first, with page details. */
export const GET = apiRoute(async ({ req, caller }) => ({ status: 200, body: await listTimeOffApi(caller, queryObject(req, ["limit", "offset"])) }));

/** POST /api/v1/time-off: adds a block (201); a replay of an idempotency key answers 200 with replayed: true. */
export const POST = apiRoute(async ({ req, caller }) => {
  const data = await createTimeOffApi(caller, await readJsonBody(req));
  return { status: data.replayed ? 200 : 201, body: { data } };
});
