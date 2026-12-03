import { acceptedResources, protectedResourceMetadataUrl } from "@/server/oauth/config";
import { CORS_HEADERS, corsJson, preflight, requestOrigin } from "@/server/oauth/http";
import { BATCH_NOT_SUPPORTED, handleBody, INVALID_REQUEST, PARSE_ERROR, rpcError } from "@/server/mcp/server";
import { rateLimit } from "@/server/http/rate-limit";
import { ADMIN_ONLY_CODE, ADMIN_ONLY_MESSAGE, authenticateBearer, type BearerAuth } from "@/server/api/token-auth";
import { reportMcpError } from "@/server/mcp/report";
import { logRequest, rpcMethodsOf } from "@/server/api/request-log";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_BODY_BYTES = 1_000_000;

function unauthorized(req: Request, error: "invalid_request" | "invalid_token" = "invalid_token"): Response {
  const meta = protectedResourceMetadataUrl(requestOrigin(req));
  return corsJson(
    { error, error_description: "Authorization required. Connect with OAuth or an API key." },
    401,
    { "WWW-Authenticate": `Bearer resource_metadata="${meta}", error="${error}"` },
  );
}

/** API keys and OAuth access tokens; only admins get through (src/server/api/token-auth.ts). */
function authenticate(req: Request): Promise<BearerAuth> {
  // OAuth tokens must have been issued for this MCP server (RFC 8707 audience check).
  return authenticateBearer(req, "mcp", (t) => t.kind !== "oauth_access" || Boolean(t.resource && acceptedResources().includes(t.resource)));
}

/** POST /mcp (Streamable HTTP): JSON-RPC requests in, JSON responses out. */
export async function POST(req: Request) {
  const startedAt = Date.now();
  const auth = await authenticate(req);
  if (!auth.ok) {
    // No WWW-Authenticate challenge: signing in again would not help a non-admin.
    if (auth.reason === "admin_only") return corsJson({ error: ADMIN_ONLY_CODE, error_description: ADMIN_ONLY_MESSAGE }, 403);
    return unauthorized(req, req.headers.get("authorization") ? "invalid_token" : "invalid_request");
  }
  const caller = auth.caller;
  let rpcMethods: string[] = [];
  const res = await (async (): Promise<Response> => {
    const limited = await rateLimit(`mcp:${caller.tokenId}`, 240, 60);
    if (!limited.allowed) return corsJson(rpcError(null, -32000, "Too many requests"), 429, { "Retry-After": String(limited.retryAfterSeconds) });

    const text = await req.text();
    if (text.length > MAX_BODY_BYTES) return corsJson(rpcError(null, -32600, "Request too large"), 413);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return corsJson(rpcError(null, PARSE_ERROR, "Parse error"), 400);
    }
    // One request is one call against the rate limit above, so a batch is refused rather than
    // run as many calls.
    if (Array.isArray(body)) return corsJson(rpcError(null, INVALID_REQUEST, BATCH_NOT_SUPPORTED), 400);
    rpcMethods = rpcMethodsOf(body);
    const result = await handleBody(caller, body, (err, tool) => reportMcpError(err, tool));
    if (result === null) return new Response(null, { status: 202, headers: CORS_HEADERS });
    return corsJson(result, 200);
  })();
  await logRequest({ via: "mcp", caller, req, status: res.status, startedAt, rpcMethods });
  return res;
}

/** No server-initiated streams: the server never sends requests or notifications. */
export function GET() {
  return new Response(null, { status: 405, headers: { ...CORS_HEADERS, Allow: "POST, OPTIONS" } });
}

export function DELETE() {
  return new Response(null, { status: 405, headers: { ...CORS_HEADERS, Allow: "POST, OPTIONS" } });
}

export function OPTIONS() {
  return preflight();
}
