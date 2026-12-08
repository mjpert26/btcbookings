import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * /api/cron/salesforce-jobs leaves enough time at the end of the function for the slowest n8n
 * request, so a job started just before the lane's deadline finishes (and its timeout reaches
 * the circuit breaker) before the platform stops the function at maxDuration.
 */

const lane = vi.hoisted(() => ({
  runSalesforceLane: vi.fn<(opts: { deadlineMs: number }) => Promise<unknown>>(async () => ({
    claimed: 0,
    succeeded: 0,
    retried: 0,
    dead: 0,
    unknownKind: 0,
    paused: [],
  })),
}));
vi.mock("@/server/salesforce/lane", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/salesforce/lane")>()),
  runSalesforceLane: lane.runSalesforceLane,
}));
vi.mock("@/server/no-shows/sweep", () => ({ runRepNoShowSweep: vi.fn(async () => ({ firstChecks: 0, rechecks: 0, mode: "off" })) }));

import { GET, maxDuration } from "@/app/api/cron/salesforce-jobs/route";
import { SALESFORCE_LANE_HEADROOM_MS } from "@/server/salesforce/lane";
import { SF_LEAD_TIMEOUT_MS } from "@/server/salesforce/jobs";
import { LEAD_ACTION_TIMEOUT_MS } from "@/server/salesforce/n8n-client";

beforeEach(() => {
  lane.runSalesforceLane.mockClear();
});

describe("Salesforce lane deadline", () => {
  it("keeps the longest n8n timeout plus a margin free", () => {
    const longest = Math.max(SF_LEAD_TIMEOUT_MS, ...Object.values(LEAD_ACTION_TIMEOUT_MS));
    expect(SALESFORCE_LANE_HEADROOM_MS).toBeGreaterThanOrEqual(longest + 5_000);
    expect(SALESFORCE_LANE_HEADROOM_MS).toBeLessThan(maxDuration * 1000);
  });

  it("passes the lane a deadline that ends before the slowest request could outlive the function", async () => {
    const res = await GET(new Request("http://localhost/api/cron/salesforce-jobs", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));
    expect(res.status).toBe(200);
    expect(lane.runSalesforceLane).toHaveBeenCalledTimes(1);
    const { deadlineMs } = lane.runSalesforceLane.mock.calls[0][0];
    expect(deadlineMs).toBeLessThanOrEqual(maxDuration * 1000 - SALESFORCE_LANE_HEADROOM_MS);
    expect(deadlineMs).toBeGreaterThan(maxDuration * 1000 - SALESFORCE_LANE_HEADROOM_MS - 5_000);
  });
});
