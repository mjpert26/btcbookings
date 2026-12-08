import { describe, expect, it } from "vitest";
import { leadActionRequestSchema } from "@/server/salesforce/lead-actions";
import { BOOKING, LEAD, TASK, changeOwner, clearTask, createTask, leadStatus, verifyBody } from "./n8n-sf-lead-actions-fixtures";

/**
 * Verify Signature of n8n/sf-lead-actions.json: the per-action request rules (the same as the
 * app's leadActionRequestSchema, spec 8.2) and the SOQL it builds (spec 8.3 to 8.5).
 */

type Body = Record<string, unknown>;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Sets a value at a dotted path ("meeting.startUtc", "acceptableOwners.0.email"); undefined deletes it. */
function withPath(body: Body, path: string, value: unknown): Body {
  const out = clone(body);
  const keys = path.split(".");
  let at: Record<string, unknown> = out;
  for (const k of keys.slice(0, -1)) at = at[k] as Record<string, unknown>;
  const last = keys.at(-1)!;
  if (value === undefined) delete at[last];
  else at[last] = value;
  return out;
}

const VALID: Body[] = [changeOwner(), leadStatus(), createTask(), clearTask()];

/** Mutations of one valid body: each field missing, null, of the wrong type, plus unknown keys. */
function mutations(body: Body): { name: string; body: Body }[] {
  const out: { name: string; body: Body }[] = [];
  const walk = (value: unknown, path: string) => {
    if (path) {
      out.push({ name: `${path} missing`, body: withPath(body, path, undefined) });
      out.push({ name: `${path} null`, body: withPath(body, path, null) });
      out.push({ name: `${path} number`, body: withPath(body, path, 7) });
      out.push({ name: `${path} text`, body: withPath(body, path, "x") });
      out.push({ name: `${path} object`, body: withPath(body, path, {}) });
    }
    if (value && typeof value === "object") {
      if (!Array.isArray(value)) out.push({ name: `${path || "body"} unknown key`, body: path ? withPath(body, `${path}.extra`, "x") : { ...body, extra: "x" } });
      for (const [k, v] of Object.entries(value)) walk(v, path ? `${path}.${k}` : k);
    }
  };
  walk(body, "");
  return out;
}

describe("n8n/sf-lead-actions.json: per-action validation", () => {
  it("accepts one valid request of each action", async () => {
    for (const body of VALID) {
      expect(leadActionRequestSchema.safeParse(body).success).toBe(true);
      expect((await verifyBody(body)).ok, String(body.action)).toBe(true);
    }
  });

  it("accepts and refuses exactly what leadActionRequestSchema does", async () => {
    const cases: { name: string; body: Body }[] = [];
    for (const body of VALID) {
      cases.push(...mutations(body).map((c) => ({ name: `${body.action}: ${c.name}`, body: c.body })));
    }
    const owner = changeOwner() as unknown as Body;
    const status = leadStatus() as unknown as Body;
    const task = createTask() as unknown as Body;
    const extra: [string, Body][] = [
      ["15-character Lead Id", withPath(status, "leadId", LEAD.slice(0, 15))],
      ["Lead Id with a bad prefix", withPath(status, "leadId", "001Vy00000TpHNtIAN")],
      ["Lead Id of 16 characters", withPath(status, "leadId", LEAD.slice(0, 16))],
      ["upper-case booking id", withPath(status, "bookingId", BOOKING.toUpperCase())],
      ["booking id that is not RFC 4122", withPath(status, "bookingId", "3f1c2b8e-6a51-0f0e-9a43-6e1f6b2f5a10")],
      ["key of 8 characters", { ...withPath(status, "idempotencyKey", "abcdefgh") }],
      ["key of 7 characters", withPath(status, "idempotencyKey", "abcdefg")],
      ["key of 200 characters", withPath(status, "idempotencyKey", "k".repeat(200))],
      ["key of 201 characters", withPath(status, "idempotencyKey", "k".repeat(201))],
      ["since with milliseconds", withPath(status, "since", "2026-12-10T15:00:00.000Z")],
      ["since with an offset", withPath(status, "since", "2026-12-10T10:00:00-05:00")],
      ["since as a date", withPath(status, "since", "2026-12-10")],
      ["email with a quote", withPath(status, "rep.email", "o'brien@bigthinkcapital.com")],
      ["email with a backslash", withPath(status, "rep.email", "a\\b@bigthinkcapital.com")],
      ["email without a domain", withPath(status, "rep.email", "rep@bigthinkcapital")],
      ["email with a space", withPath(status, "rep.email", " rep@bigthinkcapital.com")],
      ["email of 255 characters", withPath(status, "rep.email", `${"r".repeat(229)}@bigthinkcapital.com`)],
      ["upper-case email", withPath(status, "rep.email", "Rep.One@BigThinkCapital.com")],
      ["15-character override", withPath(status, "rep.sfUserId", "005Hp00000RepOn")],
      ["18-character override", withPath(status, "rep.sfUserId", "005Hp00000RepOnAAA")],
      ["queue as override", withPath(status, "rep.sfUserId", "00GHp00000QueueAAA")],
      ["empty override", withPath(status, "rep.sfUserId", "")],
      ["no acceptable owners", withPath(owner, "acceptableOwners", [])],
      ["20 acceptable owners", withPath(owner, "acceptableOwners", Array.from({ length: 20 }, (_, i) => ({ email: `r${i}@bigthinkcapital.com`, sfUserId: null })))],
      ["21 acceptable owners", withPath(owner, "acceptableOwners", Array.from({ length: 21 }, (_, i) => ({ email: `r${i}@bigthinkcapital.com`, sfUserId: null })))],
      ["acceptable owner with an unknown key", withPath(owner, "acceptableOwners.0.name", "Old Rep")],
      ["acceptable owner that is a string", withPath(owner, "acceptableOwners.0", "old.rep@bigthinkcapital.com")],
      ["meeting end with milliseconds", withPath(owner, "meeting.endUtc", "2026-12-10T15:30:00.000Z")],
      ["force as a string", withPath(owner, "overrideOwnerGuard", "true")],
      ["other kind", withPath(task, "kind", "merchant_no_show")],
      ["empty time zone", withPath(task, "meeting.timezone", "")],
      ["time zone of 65 characters", withPath(task, "meeting.timezone", "Z".repeat(65))],
      ["15-character Task Id", withPath(clearTask() as unknown as Body, "taskId", TASK.slice(0, 15))],
      ["Lead Id as Task Id", withPath(clearTask() as unknown as Body, "taskId", LEAD)],
      ["contract 2", withPath(status, "contract", 2)],
      ["contract as text", withPath(status, "contract", "1")],
      ["unknown action", withPath(status, "action", "delete_lead")],
      ["fields of another action", { ...status, taskId: TASK }],
      ["an array", [status] as unknown as Body],
    ];
    cases.push(...extra.map(([name, body]) => ({ name, body })));
    expect(cases.length).toBeGreaterThan(150);

    // n8n also refuses a time zone it does not know (next test); the schema checks the length only.
    const knownZone = (body: Body) => {
      const zone = (body.meeting as { timezone?: unknown } | undefined)?.timezone;
      if (body.action !== "create_task" || typeof zone !== "string") return true;
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: zone });
        return true;
      } catch {
        return false;
      }
    };
    for (const c of cases) {
      const expected = leadActionRequestSchema.safeParse(c.body).success && knownZone(c.body);
      const v = await verifyBody(c.body);
      expect(v.ok, c.name).toBe(expected);
      if (!v.ok) {
        expect(v.httpCode, c.name).toBe(400);
        expect(String(v.response?.error), c.name).toMatch(/^invalid payload: /);
      }
    }
  });

  it("names the fields of a refused request, never their values", async () => {
    const v = await verifyBody(withPath(withPath(changeOwner() as unknown as Body, "acceptableOwners.1.email", "x'y"), "meeting.extra", "secret value"));
    expect(v.response?.error).toBe("invalid payload: acceptableOwners.1.email, meeting.extra");
    expect(JSON.stringify(v)).not.toContain("secret value");
    expect(JSON.stringify(v)).not.toContain("x'y");
    expect(v.response?.action).toBe("change_owner");
    const nested = await verifyBody(withPath(leadStatus() as unknown as Body, "rep.name", "Rep One"));
    expect(nested.response?.error).toBe("invalid payload: rep.name");
  });

  it("refuses a time zone that is not an IANA zone", async () => {
    // n8n formats the Task date in this zone, so it checks the name too.
    const v = await verifyBody(createTask({ meeting: { ...createTask().meeting, timezone: "Mars/Olympus_Mons" } }));
    expect(v).toMatchObject({ ok: false, httpCode: 400, response: { error: "invalid payload: meeting.timezone" } });
    expect((await verifyBody(createTask({ meeting: { ...createTask().meeting, timezone: "America/Los_Angeles" } }))).ok).toBe(true);
    expect((await verifyBody(createTask({ meeting: { ...createTask().meeting, timezone: "UTC" } }))).ok).toBe(true);
  });
});

describe("n8n/sf-lead-actions.json: SOQL and keys", () => {
  type Built = { ok: true; write: boolean; redisKey: string; inflightKey: string; sf_base: string; soql: Record<string, string>; subjects?: Record<string, string> };
  const built = async (body: unknown) => {
    const v = await verifyBody(body);
    expect(v.ok).toBe(true);
    return v as unknown as Built;
  };

  it("builds the lead_status queries exactly as verified on 2026-12-08", async () => {
    const v = await built(leadStatus());
    expect(v.write).toBe(false);
    expect(v.sf_base).toBe("https://bigthink.my.salesforce.com/services/data/v60.0");
    expect(v.soql).toEqual({
      lead:
        "SELECT Id, IsDeleted, MasterRecordId, IsConverted, OwnerId, Status, csbs__Status_Detail__c, Meeting_booked_time__c, Meeting_No_Show_Date_Time__c, " +
        `Last_Status_Change_Date_Time__c, Last_Status_Detail_Change__c FROM Lead WHERE Id = '${LEAD}'`,
      history:
        "SELECT Field, DataType, OldValue, NewValue, CreatedDate, CreatedById, TYPEOF CreatedBy WHEN User THEN UserType END FROM LeadHistory " +
        `WHERE LeadId = '${LEAD}' AND Field IN ('Status', 'csbs__Status_Detail__c', 'leadConverted', 'Owner') AND CreatedDate >= 2026-12-10T15:00:00Z ` +
        "ORDER BY CreatedDate ASC LIMIT 200",
      rep: "SELECT Id FROM User WHERE Email = 'rep@bigthinkcapital.com' OR Username = 'rep@bigthinkcapital.com'",
    });
    // CreatedBy.UserType cannot be selected on LeadHistory (polymorphic); Salesforce answers 400.
    expect(Object.values(v.soql).join(" ")).not.toContain("CreatedBy.UserType");

    const withOverride = await built(leadStatus({ rep: { email: "Rep@BigThinkCapital.com", sfUserId: "005Hp00000RepOnAAA" } }));
    expect(withOverride.soql.rep).toBe(
      "SELECT Id FROM User WHERE Email = 'rep@bigthinkcapital.com' OR Username = 'rep@bigthinkcapital.com' OR Id = '005Hp00000RepOnAAA'",
    );
  });

  it("escapes emails for SOQL", async () => {
    const v = await built(leadStatus({ rep: { email: "o'brien@bigthinkcapital.com", sfUserId: null } }));
    expect(v.soql.rep).toBe("SELECT Id FROM User WHERE Email = 'o\\'brien@bigthinkcapital.com' OR Username = 'o\\'brien@bigthinkcapital.com'");
    const o = await built(changeOwner({ newOwner: { email: "o'brien@bigthinkcapital.com", sfUserId: null } }));
    expect(o.soql.newOwner).toBe(
      "SELECT Id, Username FROM User WHERE (Username = 'o\\'brien@bigthinkcapital.com' OR Email = 'o\\'brien@bigthinkcapital.com') AND IsActive = true AND UserType = 'Standard'",
    );
  });

  it("builds the change_owner queries", async () => {
    const v = await built(
      changeOwner({
        acceptableOwners: [
          { email: "Old.Rep@bigthinkcapital.com", sfUserId: null },
          { email: "new.rep@bigthinkcapital.com", sfUserId: "005Hp00000NewRpAAA" },
          { email: "old.rep@bigthinkcapital.com", sfUserId: "005Hp00000OldRp" },
        ],
      }),
    );
    expect(v.write).toBe(true);
    expect(v.soql).toEqual({
      newOwner:
        "SELECT Id, Username FROM User WHERE (Username = 'new.rep@bigthinkcapital.com' OR Email = 'new.rep@bigthinkcapital.com') AND IsActive = true AND UserType = 'Standard'",
      acceptable:
        "SELECT Id FROM User WHERE Email IN ('old.rep@bigthinkcapital.com', 'new.rep@bigthinkcapital.com') " +
        "OR Username IN ('old.rep@bigthinkcapital.com', 'new.rep@bigthinkcapital.com') OR Id IN ('005Hp00000NewRpAAA', '005Hp00000OldRp')",
      lead: `SELECT Id, IsDeleted, MasterRecordId, IsConverted, OwnerId, Status FROM Lead WHERE Id = '${LEAD}'`,
      ownerBack: `SELECT OwnerId FROM Lead WHERE Id = '${LEAD}'`,
    });
    // An override Id replaces the email lookup of the new owner: one active Standard user.
    const override = await built(changeOwner({ newOwner: { email: "new.rep@bigthinkcapital.com", sfUserId: "005Hp00000NewRpAAA" } }));
    expect(override.soql.newOwner).toBe("SELECT Id, Username FROM User WHERE Id = '005Hp00000NewRpAAA' AND IsActive = true AND UserType = 'Standard'");
  });

  it("builds the create_task queries, with the Task guard on Subject only", async () => {
    const v = await built(createTask());
    expect(v.write).toBe(true);
    expect(v.subjects).toEqual({
      open: `BTC Scheduler: Rep No-Show [${BOOKING}]`,
      cleared: `BTC Scheduler: Rep No-Show (cleared) [${BOOKING}]`,
    });
    expect(v.soql).toEqual({
      owner: "SELECT Id, Username FROM User WHERE (Username = 'rep@bigthinkcapital.com' OR Email = 'rep@bigthinkcapital.com') AND IsActive = true AND UserType = 'Standard'",
      lead: `SELECT Id, IsDeleted, IsConverted FROM Lead WHERE Id = '${LEAD}'`,
      taskGuard:
        `SELECT Id, Subject FROM Task WHERE WhoId = '${LEAD}' AND Subject IN ('BTC Scheduler: Rep No-Show [${BOOKING}]', ` +
        `'BTC Scheduler: Rep No-Show (cleared) [${BOOKING}]') LIMIT 1`,
    });
    // Description is a long text area: it cannot be filtered, so the guard never uses it.
    expect(v.soql.taskGuard).not.toContain("Description");
  });

  it("builds the clear_task query", async () => {
    const v = await built(clearTask());
    expect(v.write).toBe(true);
    expect(v.soql).toEqual({ task: `SELECT Id, Subject, Description FROM Task WHERE Id = '${TASK}'` });
    expect(v.subjects).toEqual({ open: `BTC Scheduler: Rep No-Show [${BOOKING}]`, cleared: `BTC Scheduler: Rep No-Show (cleared) [${BOOKING}]` });
  });

  it("keys Redis by the idempotency key", async () => {
    const v = await built(changeOwner());
    expect(v.redisKey).toBe(`btc-scheduler:lead-action:${BOOKING}:sf_owner:9d2f7a43-1c55-4c47-8b7e-0f2a1e3d4c5b`);
    expect(v.inflightKey).toBe(`btc-scheduler:lead-action:inflight:${BOOKING}:sf_owner:9d2f7a43-1c55-4c47-8b7e-0f2a1e3d4c5b`);
  });
});
