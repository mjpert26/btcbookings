import "server-only";
import { service } from "@/server/db/client";
import { loadActiveUser } from "@/server/auth/session";
import { findBearer, recordBearerUse, type BearerToken } from "@/server/oauth/server";
import { canUseIntegrations } from "@/lib/permissions";
import type { Caller } from "@/server/api/context";

/**
 * Bearer token authentication shared by the REST API (/api/v1) and the MCP server (/mcp). A
 * token acts as its owner with the owner's current role, read from the database on every
 * request. Only active admins may use the REST API and MCP server (canUseIntegrations()), so
 * demoting an admin stops their API keys and OAuth tokens at once. A token's last use
 * (api_tokens.last_used_at) is recorded only for admitted requests, so a refused token does not
 * look recently used in Admin > Integrations.
 */

/** Error code of the 403 response to a valid token whose user is not an admin. */
export const ADMIN_ONLY_CODE = "admin_only";
export const ADMIN_ONLY_MESSAGE = "The REST API and MCP server are available to admins only.";

export type BearerAuth =
  | { ok: true; caller: Caller }
  /** invalid_token: no usable token (answer 401). admin_only: a valid token of a non-admin (answer 403). */
  | { ok: false; reason: "invalid_token" | "admin_only" };

/**
 * Authenticates the request's "Authorization: Bearer <token>" header. `accepts` decides which
 * resolved tokens the endpoint takes (the REST API takes API keys only; the MCP server checks
 * the audience of OAuth access tokens).
 */
export async function authenticateBearer(req: Request, via: "api" | "mcp", accepts: (token: BearerToken) => boolean): Promise<BearerAuth> {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!m) return { ok: false, reason: "invalid_token" };
  const t = await findBearer(m[1]);
  if (!t || !accepts(t)) return { ok: false, reason: "invalid_token" };
  const user = await loadActiveUser(service(), t.userId);
  if (!user) return { ok: false, reason: "invalid_token" };
  if (!canUseIntegrations(user.role)) return { ok: false, reason: "admin_only" };
  await recordBearerUse(t);
  return { ok: true, caller: { user, via, tokenId: t.tokenId, clientId: t.clientId } };
}
