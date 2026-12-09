import { describe, expect, it } from "vitest";
import { changeOwnerResponseSchema, leadActionRequestSchema } from "@/server/salesforce/lead-actions";
import {
  MAX_ACCEPTABLE_OWNERS,
  buildChangeOwnerRequest,
  ownerSyncAuditAfter,
  ownerSyncOutcome,
  skippedOwnerSync,
  type OwnerSyncContext,
  type OwnerSyncHost,
} from "@/server/salesforce/owner-sync-payload";

const BOOKING = "3f1c2b8e-6a51-4f0e-9a43-6e1f6b2f5a10";
const REQUEST = "7d2a9a4c-1b6e-4c51-8f1e-2f0c3b6a9d11";
const LEAD = "00Q5e00000AbCdEEAV";
const NEW_OWNER_SF = "005Vy00000TpHNtIAN";

const host = (n: number, sfUserId: string | null = null): OwnerSyncHost => ({
  userId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  email: `rep${n}@bigthinkcapital.com`,
  sfUserId,
});

const base = {
  bookingId: BOOKING,
  requestId: REQUEST,
  trigger: "swap" as const,
  leadId: LEAD,
  newOwner: host(1, NEW_OWNER_SF),
  hosts: [host(1, NEW_OWNER_SF), host(2), host(3)],
  startAt: new Date("2026-12-10T15:00:00.750Z"),
  endAt: new Date("2026-12-10T15:30:00.250Z"),
};

describe("buildChangeOwnerRequest", () => {
  it("builds a request that passes the strict n8n schema", () => {
    const req = buildChangeOwnerRequest(base);
    expect(leadActionRequestSchema.safeParse(req).success).toBe(true);
    expect(req).toEqual({
      source: "btc-scheduler",
      contract: 1,
      action: "change_owner",
      idempotencyKey: `${BOOKING}:sf_owner:${REQUEST}`,
      bookingId: BOOKING,
      leadId: LEAD,
      newOwner: { email: "rep1@bigthinkcapital.com", sfUserId: NEW_OWNER_SF },
      acceptableOwners: [
        { email: "rep1@bigthinkcapital.com", sfUserId: NEW_OWNER_SF },
        { email: "rep2@bigthinkcapital.com", sfUserId: null },
        { email: "rep3@bigthinkcapital.com", sfUserId: null },
      ],
      moveMeetingTask: true,
      overrideOwnerGuard: false,
      meeting: { startUtc: "2026-12-10T15:00:00Z", endUtc: "2026-12-10T15:30:00Z" },
    });
  });

  it("puts the new owner first even when the hosts list it later or not at all", () => {
    expect(buildChangeOwnerRequest({ ...base, hosts: [host(2), host(1, NEW_OWNER_SF)] }).acceptableOwners.map((o) => o.email)).toEqual([
      "rep1@bigthinkcapital.com",
      "rep2@bigthinkcapital.com",
    ]);
    expect(buildChangeOwnerRequest({ ...base, hosts: [] }).acceptableOwners).toEqual([{ email: "rep1@bigthinkcapital.com", sfUserId: NEW_OWNER_SF }]);
  });

  it("drops repeated people and emails that differ only in case", () => {
    const shouting = { ...host(2), email: "REP2@BigThinkCapital.com" };
    const req = buildChangeOwnerRequest({ ...base, hosts: [host(1, NEW_OWNER_SF), host(2), shouting, host(2)] });
    expect(req.acceptableOwners.map((o) => o.email)).toEqual(["rep1@bigthinkcapital.com", "rep2@bigthinkcapital.com"]);
  });

  it("sends at most 20 acceptable owners, the new owner included, most recent first", () => {
    const hosts = Array.from({ length: 30 }, (_, i) => host(i + 2));
    const req = buildChangeOwnerRequest({ ...base, hosts });
    expect(req.acceptableOwners).toHaveLength(MAX_ACCEPTABLE_OWNERS);
    expect(req.acceptableOwners[0].email).toBe("rep1@bigthinkcapital.com");
    expect(req.acceptableOwners[1].email).toBe("rep2@bigthinkcapital.com");
    expect(req.acceptableOwners[19].email).toBe("rep20@bigthinkcapital.com");
    expect(leadActionRequestSchema.safeParse(req).success).toBe(true);
  });

  it("sends the override only for an admin re-sync", () => {
    expect(buildChangeOwnerRequest({ ...base, overrideOwnerGuard: true }).overrideOwnerGuard).toBe(false);
    expect(buildChangeOwnerRequest({ ...base, trigger: "resync", overrideOwnerGuard: true }).overrideOwnerGuard).toBe(true);
    expect(buildChangeOwnerRequest({ ...base, trigger: "resync" }).overrideOwnerGuard).toBe(false);
  });
});

const ctx: OwnerSyncContext = { trigger: "swap", requestId: REQUEST, overrideOwnerGuard: false };
const TARGET = host(1).userId;

function answer(body: Record<string, unknown>) {
  return changeOwnerResponseSchema.parse({ action: "change_owner", leadId: LEAD, retryable: false, problems: [], ...body });
}

describe("owner sync results", () => {
  it("records a run-time skip without a target or Salesforce Ids", () => {
    expect(skippedOwnerSync(ctx, "no_lead")).toEqual({
      trigger: "swap",
      requestId: REQUEST,
      status: "skipped",
      reason: "no_lead",
      targetUserId: null,
      ownerApplied: null,
      taskMoved: 0,
      previousOwnerId: null,
      ownerId: null,
      overrideOwnerGuard: false,
      replayed: false,
      problems: [],
    });
  });

  it("records updated and unchanged answers with the owner Ids", () => {
    const updated = ownerSyncOutcome(
      ctx,
      TARGET,
      answer({ status: "updated", previousOwnerId: "005Vy00000TpHNuIAN", ownerId: NEW_OWNER_SF, ownerApplied: true, taskMoved: 1 }),
    );
    expect(updated).toEqual({
      ok: true,
      result: {
        trigger: "swap",
        requestId: REQUEST,
        status: "updated",
        reason: null,
        targetUserId: TARGET,
        ownerApplied: true,
        taskMoved: 1,
        previousOwnerId: "005Vy00000TpHNuIAN",
        ownerId: NEW_OWNER_SF,
        overrideOwnerGuard: false,
        replayed: false,
        problems: [],
      },
    });
    const unchanged = ownerSyncOutcome(ctx, TARGET, answer({ status: "unchanged", ownerId: NEW_OWNER_SF, ownerApplied: true, taskMoved: 2, replayed: true }));
    expect(unchanged.ok && unchanged.result).toMatchObject({ status: "unchanged", reason: null, taskMoved: 2, replayed: true });
  });

  it("keeps the problems n8n reported with an outcome (spec 8.3)", () => {
    const problems = ["Meeting Booked Task move failed: FIELD_CUSTOM_VALIDATION_EXCEPTION", "Owner read-back failed: timeout"];
    const updated = ownerSyncOutcome(ctx, TARGET, answer({ status: "updated", ownerId: NEW_OWNER_SF, ownerApplied: null, taskMoved: 0, problems }));
    expect(updated.ok && updated.result.problems).toEqual(problems);
    const skipped = ownerSyncOutcome(ctx, TARGET, answer({ status: "skipped", reason: "hot_lead", problems: ["Lead read failed"] }));
    expect(skipped.ok && skipped.result.problems).toEqual(["Lead read failed"]);
    const many = ownerSyncOutcome(ctx, TARGET, answer({ status: "unchanged", problems: Array.from({ length: 30 }, (_, i) => `p${i}`) }));
    expect(many.ok && many.result.problems).toHaveLength(10);
  });

  it("keeps every known change_owner skip reason", () => {
    for (const reason of ["owner_not_found", "owner_ambiguous", "owner_changed_elsewhere", "converted_lead", "lead_not_found", "lead_merged", "parking_owner", "hot_lead"]) {
      const out = ownerSyncOutcome(ctx, TARGET, answer({ status: "skipped", reason }));
      expect(out).toMatchObject({ ok: true, result: { status: "skipped", reason, targetUserId: TARGET } });
    }
  });

  it("refuses a skip without a known reason and an error answer", () => {
    expect(ownerSyncOutcome(ctx, TARGET, answer({ status: "skipped", reason: "something_new" }))).toEqual({
      ok: false,
      transient: false,
      message: 'n8n change_owner skipped with an unknown reason "something_new"',
    });
    expect(ownerSyncOutcome(ctx, TARGET, answer({ status: "skipped", reason: null }))).toMatchObject({ ok: false, transient: false });
    // A reason that is not a plain code is not copied into last_error.
    expect(ownerSyncOutcome(ctx, TARGET, answer({ status: "skipped", reason: "Owner is jane@example.com" }))).toEqual({
      ok: false,
      transient: false,
      message: "n8n change_owner skipped with an unknown reason",
    });
    expect(ownerSyncOutcome(ctx, TARGET, answer({ status: "error", error: "Salesforce unavailable", retryable: true }))).toEqual({
      ok: false,
      transient: true,
      message: "n8n change_owner failed: Salesforce unavailable",
    });
  });

  it("puts no Salesforce Ids in the booking audit entry", () => {
    const out = ownerSyncOutcome(
      { ...ctx, trigger: "resync", overrideOwnerGuard: true },
      TARGET,
      answer({ status: "updated", previousOwnerId: "005Vy00000TpHNuIAN", ownerId: NEW_OWNER_SF, ownerApplied: false, taskMoved: 0 }),
    );
    if (!out.ok) throw new Error("expected a result");
    const after = ownerSyncAuditAfter("job-1", out.result);
    expect(after).toEqual({ jobId: "job-1", trigger: "resync", status: "updated", reason: null, ownerApplied: false, taskMoved: 0 });
    expect(JSON.stringify(after)).not.toMatch(/00[5GQ]/);
  });
});
