import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import type { Caller } from "@/server/api/context";
import { createApiKey } from "@/server/oauth/server";
import { loadActiveUser } from "@/server/auth/session";
import { handleBody } from "@/server/mcp/server";
import { POST as mcpPOST } from "@/app/api/mcp/route";

/** SEC-2: a JSON-RPC batch must not run several tool calls against one rate-limit count. */

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
});

const BATCH_ERROR = { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Batch requests are not supported" } };

function post(token: string, body: unknown): Promise<Response> {
  return mcpPOST(
    new Request("http://localhost:3000/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

const createUserCall = (id: number, email: string) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "create_user", arguments: { email, name: `Rep ${id}` } },
});

async function usersNamed(emails: string[]) {
  return sql<{ email: string }[]>`select email from app.users where email = any(${emails})`;
}

describe("POST /mcp with a JSON-RPC batch", () => {
  it("rejects the batch with 400 and -32600 without running any message", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const { id: tokenId, key } = await createApiKey(admin.id, "batch", { expiresInDays: 30 });
    const emails = ["batch.one@bigthinkcapital.com", "batch.two@bigthinkcapital.com", "batch.three@bigthinkcapital.com"];

    const res = await post(key, emails.map((email, i) => createUserCall(i + 1, email)));
    expect(res.status).toBe(400);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.json()).toEqual(BATCH_ERROR);
    expect(await usersNamed(emails)).toEqual([]);

    // The request counted once against the per-token limit, and was logged as a 400.
    const [limit] = await sql<{ count: number }[]>`select count from app.rate_limits where key = ${`mcp:${tokenId}`}`;
    expect(Number(limit.count)).toBe(1);
    const logged = await sql<{ status: number; rpc_methods: string[] }[]>`select status, rpc_methods from app.api_request_log`;
    expect(logged).toEqual([{ status: 400, rpc_methods: [] }]);
  });

  it("rejects empty and notification-only batches the same way", async () => {
    const user = await makeUser(sql, { role: "admin" });
    const { key } = await createApiKey(user.id, "batch", { expiresInDays: 30 });
    for (const body of [[], [{ jsonrpc: "2.0", method: "notifications/initialized" }], [{ jsonrpc: "2.0", id: 1, method: "ping" }]]) {
      const res = await post(key, body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(BATCH_ERROR);
    }
  });

  it("still runs a single message", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const { key } = await createApiKey(admin.id, "single", { expiresInDays: 30 });
    const res = await post(key, createUserCall(7, "single.rep@bigthinkcapital.com"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { id: number; result: { isError: boolean } };
    expect(body).toMatchObject({ id: 7, result: { isError: false } });
    expect(await usersNamed(["single.rep@bigthinkcapital.com"])).toHaveLength(1);

    const ping = await post(key, { jsonrpc: "2.0", id: "p", method: "ping" });
    expect(await ping.json()).toEqual({ jsonrpc: "2.0", id: "p", result: {} });
  });
});

describe("handleBody", () => {
  it("returns one error for an array instead of handling its messages", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const caller: Caller = { user: (await loadActiveUser(sql, admin.id))!, via: "mcp", tokenId: null, clientId: null };
    const reported: string[] = [];
    const out = await handleBody(caller, [createUserCall(1, "direct.batch@bigthinkcapital.com")], (_err, tool) => {
      reported.push(tool);
    });
    expect(out).toEqual(BATCH_ERROR);
    expect(reported).toEqual([]);
    expect(await usersNamed(["direct.batch@bigthinkcapital.com"])).toEqual([]);
  });
});
