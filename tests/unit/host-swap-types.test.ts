import { describe, expect, it } from "vitest";
import { collapseConflictCodes, HARD_BLOCKS, SWAP_ERROR_STATUS } from "@/lib/host-swap";

describe("collapseConflictCodes", () => {
  it("collapses time off and out of office into unavailable, once, in a stable order", () => {
    expect(
      collapseConflictCodes([
        { code: "outside_working_hours" },
        { code: "time_off" },
        { code: "out_of_office" },
        { code: "outlook_busy" },
        { code: "outlook_busy" },
      ]),
    ).toEqual(["outlook_busy", "unavailable", "outside_working_hours"]);
    expect(collapseConflictCodes([{ code: "outlook_not_verified" }, { code: "unavailable" }])).toEqual(["outlook_not_verified", "unavailable"]);
    expect(collapseConflictCodes([])).toEqual([]);
  });
});

describe("swap error codes", () => {
  it("map every hard block to 409 and the request errors as the spec says", () => {
    for (const block of HARD_BLOCKS) expect(SWAP_ERROR_STATUS[block], block).toBe(409);
    expect(SWAP_ERROR_STATUS).toMatchObject({
      invalid_request: 400,
      from_required: 400,
      forbidden: 403,
      not_found: 404,
      host_unavailable: 409,
      idempotency_conflict: 409,
    });
  });
});
