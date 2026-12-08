import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { resetEnvCache } from "@/server/env";
import { verifySignature } from "@/server/crypto/hmac";
import { resetIntegrationSettingsCache } from "@/server/settings/integrations";
import { PermanentJobError, RetryAfterError, type AttemptLog, type JobRow } from "@/server/jobs/types";
import { REP_NO_SHOW_CHECK_MAX_ATTEMPTS } from "@/server/no-shows/job-enqueue";
import { N8nTransientError, postLeadAction, throwLeadActionFailure, type LeadActionFailure } from "@/server/salesforce/n8n-client";
import { collectN8nOutcomes, type N8nOutcome } from "@/server/salesforce/circuit-breaker";
import type { LeadStatusRequest } from "@/server/salesforce/lead-actions";

const SECRET = "test-n8n-signing-secret";
const URL_ = "https://api.bigthinkcapital.com/webhook/btc-scheduler/lead-action";
const BOOKING = "3f1c2b8e-6a51-4f0e-9a43-6e1f6b2f5a10";
const LEAD = "00Q5e00000AbCdEEAV";

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  resetIntegrationSettingsCache();
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  resetIntegrationSettingsCache();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetEnvCache();
  resetIntegrationSettingsCache();
});

const request: LeadStatusRequest = {
  source: "btc-scheduler",
  contract: 1,
  action: "lead_status",
  idempotencyKey: `${BOOKING}:rep_no_show_check:1`,
  bookingId: BOOKING,
  leadId: LEAD,
  since: "2026-12-10T15:00:00Z",
  rep: { email: "rep@bigthinkcapital.com", sfUserId: null },
};

const okBody = {
  status: "ok",
  action: "lead_status",
  leadId: LEAD,
  lead: {
    isDeleted: false,
    merged: false,
    isConverted: false,
    status: "Working - Contacted",
    statusDetail: "Meeting Booked",
    meetingBookedTime: "2026-12-10T15:00:00.000+0000",
    noShowStampedAt: null,
    lastStatusChangeAt: null,
    lastStatusDetailChangeAt: null,
  },
  rep: { resolved: true, userIds: ["005Vy00000TpHNtIAN"] },
  owner: { atStart: "005Vy00000TpHNtIAN", now: "005Vy00000TpHNtIAN" },
  otherRecords: { openLeads: 0, contacts: 0 },
  changes: [],
  truncated: false,
  retryable: false,
  problems: [],
};

function respond(status: number, body: unknown, headers: Record<string, string> = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe("postLeadAction", () => {
  it("signs the request and parses a lead_status answer", async () => {
    const { fetchImpl, calls } = respond(200, okBody);
    const logs: AttemptLog[] = [];
    const out = await postLeadAction(request, { fetch: fetchImpl, log: (e) => logs.push(e) });

    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.response.status).toBe("ok");
    expect(out.response.rep).toEqual({ resolved: true, userIds: ["005Vy00000TpHNtIAN"] });
    expect(out.response.lead?.statusDetail).toBe("Meeting Booked");
    expect(out.response.lead?.meetingBookedTime).toBe("2026-12-10T15:00:00Z");
    expect(out.response.truncated).toBe(false);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(URL_);
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers["idempotency-key"]).toBe(request.idempotencyKey);
    expect(verifySignature(SECRET, calls[0].init.body as string, headers["x-btc-timestamp"], headers["x-btc-signature"])).toEqual({ ok: true });

    // The attempt log names fields, never values.
    expect(logs).toEqual([
      { request: { method: "POST", url: URL_, action: "lead_status", fields: Object.keys(request).sort() } },
      { responseCode: 200 },
    ]);
    expect(JSON.stringify(logs)).not.toContain("rep@bigthinkcapital.com");
  });

  it("treats malformed optional parts as missing", async () => {
    const { fetchImpl } = respond(200, { ...okBody, otherRecords: "lots", lead: 7, changes: [{ field: "Status" }], problems: "x" });
    const out = await postLeadAction(request, { fetch: fetchImpl });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.response.otherRecords).toBeNull();
    expect(out.response.lead).toBeNull();
    expect(out.response.changes).toBeNull();
    // The lead, its change list and otherRecords are safety fields: unknown means truncated history.
    expect(out.response.truncated).toBe(true);
    expect(out.response.problems).toEqual(["lead_status fields missing or malformed: lead, changes, otherRecords"]);
  });

  it.each([
    [401, { status: "error", error: "bad signature", retryable: false }, true],
    [404, "Not Found", true],
    [500, "<html>error</html>", true],
    [503, { status: "error", error: "Salesforce unavailable", retryable: true }, true],
    [422, { status: "error", error: "invalid leadId", retryable: false }, false],
    [400, "bad request", false],
    [413, "too large", false],
  ])("classifies HTTP %i", async (status, body, transientExpected) => {
    const { fetchImpl } = respond(status, body);
    const out = await postLeadAction(request, { fetch: fetchImpl });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.transient).toBe(transientExpected);
    expect(out.httpStatus).toBe(status);
  });

  it.each([
    // An error body without `retryable` is retried, as in sf_lead_create.
    [503, { status: "error", error: "Salesforce unavailable" }, true],
    [404, { status: "error", error: "workflow inactive" }, true],
    [200, { status: "error", error: "unknown" }, true],
    [500, { status: "error", error: "unknown", retryable: "no" }, true],
    // 404 and 5xx are retried whatever the body says.
    [503, { status: "error", error: "Salesforce unavailable", retryable: false }, true],
    [404, { status: "error", error: "workflow inactive", retryable: false }, true],
    // Only an explicit retryable: false, or 400, 413 and 422, is permanent.
    [200, { status: "error", error: "invalid leadId", retryable: false }, false],
    [422, { status: "error", error: "invalid leadId" }, false],
    [400, { status: "error", error: "invalid body", retryable: false }, false],
    [422, { status: "error", error: "in_flight", retryable: true }, true],
  ])("classifies HTTP %i with the error body %j", async (status, body, transientExpected) => {
    const { fetchImpl } = respond(status, body);
    const out = await postLeadAction(request, { fetch: fetchImpl });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.transient).toBe(transientExpected);
    expect(out.httpStatus).toBe(status);
    expect(out.body?.error).toBe(body.error);
  });

  it("honours Retry-After on 429", async () => {
    const { fetchImpl } = respond(429, "slow down", { "retry-after": "42" });
    const out = await postLeadAction(request, { fetch: fetchImpl });
    expect(out).toMatchObject({ ok: false, transient: true, httpStatus: 429, retryAfterSeconds: 42 });
  });

  it("honours Retry-After on a 429 with an error body", async () => {
    const { fetchImpl } = respond(429, { status: "error", error: "rate limited", retryable: false }, { "retry-after": "42" });
    const out = await postLeadAction(request, { fetch: fetchImpl });
    expect(out).toMatchObject({ ok: false, transient: true, httpStatus: 429, retryAfterSeconds: 42, body: { error: "rate limited" } });
  });

  it("treats a 2xx answer that does not match the action as transient", async () => {
    const { fetchImpl } = respond(200, { status: "created", action: "create_task" });
    const out = await postLeadAction(request, { fetch: fetchImpl });
    expect(out).toMatchObject({ ok: false, transient: true, httpStatus: 200 });
  });

  it("treats a timeout as transient", async () => {
    const hanging = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      })) as unknown as typeof fetch;
    const out = await postLeadAction(request, { fetch: hanging, timeoutMs: 20 });
    expect(out).toMatchObject({ ok: false, transient: true, httpStatus: null, message: "n8n request failed: timed out" });
  });

  it("does not call n8n without a signing secret", async () => {
    vi.stubEnv("N8N_SIGNING_SECRET", "");
    resetEnvCache();
    const { fetchImpl, calls } = respond(200, okBody);
    const out = await postLeadAction(request, { fetch: fetchImpl });
    expect(out).toMatchObject({ ok: false, transient: true, message: "N8N_SIGNING_SECRET is not configured" });
    expect(calls).toHaveLength(0);
  });
});

describe("postLeadAction and the circuit breaker", () => {
  async function reported(run: () => Promise<unknown>): Promise<N8nOutcome[]> {
    const outcomes: N8nOutcome[] = [];
    await collectN8nOutcomes(outcomes, run);
    return outcomes;
  }

  it("reports every request it sends: transient failures as transient, anything else as answered", async () => {
    expect(await reported(() => postLeadAction(request, { fetch: respond(200, okBody).fetchImpl }))).toEqual(["answered"]);
    expect(await reported(() => postLeadAction(request, { fetch: respond(422, { status: "error", error: "invalid leadId", retryable: false }).fetchImpl }))).toEqual([
      "answered",
    ]);
    expect(await reported(() => postLeadAction(request, { fetch: respond(404, "Not Found").fetchImpl }))).toEqual(["transient"]);
    expect(await reported(() => postLeadAction(request, { fetch: respond(503, { status: "error", error: "down", retryable: true }).fetchImpl }))).toEqual([
      "transient",
    ]);
  });

  it("reports a missing signing secret as transient and a refused body not at all", async () => {
    expect(await reported(() => postLeadAction({ ...request, leadId: "not-a-lead" }, { fetch: respond(200, okBody).fetchImpl }))).toEqual([]);
    vi.stubEnv("N8N_SIGNING_SECRET", "");
    resetEnvCache();
    expect(await reported(() => postLeadAction(request, { fetch: respond(200, okBody).fetchImpl }))).toEqual(["transient"]);
  });
});

describe("throwLeadActionFailure", () => {
  const base: LeadActionFailure = { ok: false, transient: true, httpStatus: 503, message: "n8n lead_status failed", retryAfterSeconds: null, body: null };

  it("throws a RetryAfterError on the lead retry schedule for transient failures", () => {
    let thrown: unknown;
    try {
      throwLeadActionFailure(base, { attempts: 1, max_attempts: 8 });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(N8nTransientError);
    expect(thrown).toBeInstanceOf(RetryAfterError);
    // First delay of the lead schedule: 60 seconds plus up to 10% jitter.
    expect((thrown as RetryAfterError).retryAfterSeconds).toBeGreaterThanOrEqual(60);
    expect((thrown as RetryAfterError).retryAfterSeconds).toBeLessThanOrEqual(66);
  });

  it("uses Retry-After when n8n sent one", () => {
    expect(() => throwLeadActionFailure({ ...base, retryAfterSeconds: 42 }, { attempts: 1, max_attempts: 8 })).toThrow(
      expect.objectContaining({ retryAfterSeconds: 42 }),
    );
  });

  it("uses the rep no-show check's 12-attempt budget: 60 s first, 12 h from attempt 7, about 74 h in all", () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const delay = (attempts: number) => {
      // The handler passes its job row; the kind selects the retry budget.
      const job: Pick<JobRow, "kind" | "attempts" | "max_attempts"> = { kind: "rep_no_show_check", attempts, max_attempts: REP_NO_SHOW_CHECK_MAX_ATTEMPTS };
      try {
        throwLeadActionFailure(base, job);
      } catch (err) {
        return (err as RetryAfterError).retryAfterSeconds;
      }
      throw new Error("throwLeadActionFailure returned");
    };
    const delays = Array.from({ length: REP_NO_SHOW_CHECK_MAX_ATTEMPTS - 1 }, (_, i) => delay(i + 1));
    expect(delays[0]).toBe(60);
    expect(delays.slice(6)).toEqual([43_200, 43_200, 43_200, 43_200, 43_200]);
    const hours = delays.reduce((a, b) => a + b, 0) / 3600;
    expect(hours).toBeGreaterThan(74);
    expect(hours).toBeLessThan(75);
    // Other lane kinds keep the lead budget (8 attempts): the 8th attempt waits 12 hours.
    const lead: Pick<JobRow, "kind" | "attempts" | "max_attempts"> = { kind: "sf_rep_no_show_task", attempts: 7, max_attempts: 8 };
    expect(() => throwLeadActionFailure(base, lead)).toThrow(expect.objectContaining({ retryAfterSeconds: 43_200 }));
  });

  it("throws a PermanentJobError with the result for permanent failures", () => {
    expect(() => throwLeadActionFailure({ ...base, transient: false }, { attempts: 1, max_attempts: 8 }, { status: "error" })).toThrow(
      PermanentJobError,
    );
  });
});
