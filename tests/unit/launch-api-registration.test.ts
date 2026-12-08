import { describe, expect, it } from "vitest";
import { TOOLS } from "@/server/mcp/tools";
import { HOST_SWAP_TOOLS } from "@/server/mcp/tools-host-swap";
import { TIME_OFF_TOOLS } from "@/server/mcp/tools-time-off";
import { MERCHANT_NO_SHOW_TOOLS } from "@/server/mcp/tools-merchant-no-show";
import { REP_NO_SHOW_TOOLS } from "@/server/mcp/tools-rep-no-show";
import { openApiDocument } from "@/server/api/openapi";
import { LAUNCH_API_ERRORS, launchApiError } from "@/server/api/errors";
import { noShowErrorCode } from "@/server/no-shows/sql-errors";

/**
 * Registration points of the API (work package A): MCP tool modules and OpenAPI path modules
 * are listed by the shared files, so packages B to K add tools and paths without editing them.
 */

describe("MCP tool modules", () => {
  it("are listed by TOOLS and start empty", () => {
    for (const mod of [HOST_SWAP_TOOLS, TIME_OFF_TOOLS, MERCHANT_NO_SHOW_TOOLS, REP_NO_SHOW_TOOLS]) {
      expect(mod).toEqual([]);
      for (const t of mod) expect(TOOLS).toContain(t);
    }
    const names = TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(expect.arrayContaining(["list_bookings", "cancel_booking", "schedule_meeting", "list_audit_log"]));
  });
});

describe("OpenAPI path modules", () => {
  it("keep the existing paths and the new list filters", () => {
    const doc = openApiDocument();
    expect(Object.keys(doc.paths)).toEqual(expect.arrayContaining(["/bookings", "/bookings/{id}/cancel", "/import/calendly"]));
    const params = (doc.paths["/bookings"].get as unknown as { parameters: { name: string }[] }).parameters.map((p) => p.name);
    expect(params).toEqual(expect.arrayContaining(["salesforceLeadId", "noShow"]));
  });
});

describe("launch API errors", () => {
  it("map codes to the spec's HTTP statuses", () => {
    expect(LAUNCH_API_ERRORS).toMatchObject({
      from_required: 400,
      forbidden: 403,
      not_found: 404,
      host_unavailable: 409,
      host_double_booked: 409,
      time_off_limit: 409,
      idempotency_key_used: 409,
      not_started: 409,
      not_marked: 409,
      not_recorded: 409,
      reason_required: 409,
    });
    const err = launchApiError("host_unavailable", { checkedLive: true, conflicts: [], canForce: false });
    expect(err).toMatchObject({ status: 409, code: "host_unavailable", details: { canForce: false } });
  });

  it("map the no-show SQLSTATEs", () => {
    expect(noShowErrorCode({ code: "BTC21" }, "not_marked")).toBe("not_started");
    expect(noShowErrorCode({ code: "BTC23" }, "not_marked")).toBe("not_marked");
    expect(noShowErrorCode({ code: "BTC23" }, "not_recorded")).toBe("not_recorded");
    expect(noShowErrorCode({ code: "BTC20" }, "not_marked")).toBe("forbidden");
    expect(noShowErrorCode({ code: "42501" }, "not_recorded")).toBe("forbidden");
    expect(noShowErrorCode({ code: "BTC25" }, "not_marked")).toBe("imported");
    expect(noShowErrorCode({ code: "23505" }, "not_marked")).toBeNull();
  });
});
