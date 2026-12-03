import { NextResponse } from "next/server";
import { getSessionUser } from "@/server/auth/session";
import { withSessionUser } from "@/server/db/client";
import { searchFor } from "@/server/search";
import { EMPTY_SEARCH, parseSearchQuery } from "@/lib/search";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * Quick search (Ctrl+K) for the signed-in user: GET /api/search?q=<2 to 100 characters>.
 * Without a session: 401. With a missing or invalid q: an empty result. Runs in the user's RLS
 * transaction, so while an admin is signed in as someone it returns that person's results.
 * People only for users.manage; booking pages only from the user's Booking pages list
 * (src/server/search.ts). Never cached.
 */
export async function GET(request: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });
  const q = parseSearchQuery(new URL(request.url).searchParams.get("q"));
  if (!q) return NextResponse.json(EMPTY_SEARCH, { headers: NO_STORE });
  const results = await withSessionUser(user, (tx) => searchFor(tx, user, q));
  return NextResponse.json(results, { headers: NO_STORE });
}
