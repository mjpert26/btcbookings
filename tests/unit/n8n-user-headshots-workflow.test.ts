import { describe, expect, it } from "vitest";
import * as nodeCrypto from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { signRequest } from "@/server/crypto/hmac";
import { headshotResponseSchema } from "@/server/salesforce/headshots";

/**
 * Static checks of n8n/sf-user-headshots.json and offline runs of its Code nodes, with
 * stand-ins for the n8n globals. The signature is made with the app's own HMAC code and the
 * shaped answer is parsed with the app's response schema.
 */

type N8nNode = { name: string; type: string; parameters: Record<string, unknown> & { jsCode?: string; path?: string; url?: string } };
type Workflow = { name: string; nodes: N8nNode[]; connections: Record<string, { main: { node: string }[][] }> };

const wf = JSON.parse(readFileSync(fileURLToPath(new URL("../../n8n/sf-user-headshots.json", import.meta.url)), "utf8")) as Workflow;
const byName = new Map(wf.nodes.map((n) => [n.name, n]));
const SECRET = "unit-n8n-signing-secret";

type Ctx = { $env: Record<string, string>; $input: { first: () => unknown; all: () => unknown[] }; helpers?: unknown };
async function runCode(name: string, ctx: Ctx): Promise<{ json: Record<string, unknown> }[]> {
  const code = byName.get(name)!.parameters.jsCode!;
  const fn = new Function("require", "$env", "$input", `return (async function () {\n${code}\n}).call(this);`);
  const req = (m: string) => (m === "crypto" ? nodeCrypto : (() => { throw new Error(`unexpected require ${m}`); })());
  return fn.call({ helpers: ctx.helpers }, req, ctx.$env, ctx.$input);
}

describe("n8n SF User Headshots workflow", () => {
  it("is the webhook path the app calls by default", () => {
    expect(wf.name).toBe("BTC Scheduler - SF User Headshots");
    expect(byName.get("Headshot Webhook")!.parameters.path).toBe("btc-scheduler/user-headshots");
    expect(wf.connections["Signature Valid?"].main[0][0].node).toBe("Get SF Token");
    expect(wf.connections["Signature Valid?"].main[1][0].node).toBe("Respond 401");
  });

  it("queries only active standard users and the two photo fields", () => {
    const url = byName.get("Query Users")!.parameters.url!;
    expect(url).toContain("SELECT Email, Headshot_Photo__c, User_Photo_URL__c FROM User WHERE IsActive = true AND UserType = 'Standard'");
  });

  it("accepts a request signed by the app and refuses a bad one", async () => {
    const raw = JSON.stringify({ source: "btc-scheduler", contract: 1 });
    const run = (headers: Record<string, string>) =>
      runCode("Verify Signature", {
        $env: { BTC_SCHEDULER_N8N_SIGNING_SECRET: SECRET },
        $input: { first: () => ({ json: { headers }, binary: { data: {} } }), all: () => [] },
        helpers: { getBinaryDataBuffer: async () => Buffer.from(raw, "utf8") },
      });
    expect((await run(signRequest(SECRET, raw)))[0].json).toEqual({ valid: true, reason: "ok" });
    expect((await run(signRequest("wrong-secret", raw)))[0].json).toMatchObject({ valid: false, reason: "bad_signature" });
  });

  it("shapes Salesforce pages into the app's contract", async () => {
    const pages = [
      { json: { records: [{ attributes: {}, Email: "A@X.com", Headshot_Photo__c: "https://a.supabase.co/a.png", User_Photo_URL__c: null }] } },
      { json: { records: [{ attributes: {}, Email: "b@x.com", Headshot_Photo__c: null, User_Photo_URL__c: "https://b.supabase.co/b.png" }, { Email: null }] } },
    ];
    const out = await runCode("Shape Response", { $env: {}, $input: { first: () => pages[0], all: () => pages } });
    const parsed = headshotResponseSchema.parse(out[0].json);
    expect(parsed.users).toEqual([
      { email: "a@x.com", headshotPhotoUrl: "https://a.supabase.co/a.png", userPhotoUrl: null },
      { email: "b@x.com", headshotPhotoUrl: null, userPhotoUrl: "https://b.supabase.co/b.png" },
    ]);
  });
});
