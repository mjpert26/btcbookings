import { describe, expect, it } from "vitest";
import {
  isSalesforceId18,
  normalizeSalesforceId,
  salesforceIdPattern,
  salesforceIdSchema,
  SALESFORCE_ID_PREFIX,
  toSalesforceId18,
} from "@/lib/salesforce-id";
import { toSalesforceId18 as fromSyncDiff } from "@/server/sync/diff";

describe("toSalesforceId18", () => {
  it("adds the case checksum to a 15-character Id", () => {
    expect(toSalesforceId18("00Q5e00000AbCdE")).toBe("00Q5e00000AbCdEEAV");
    expect(toSalesforceId18("00QVy00000TestA")).toBe("00QVy00000TestAMAR");
    expect(toSalesforceId18("005Vy00000TpHNt")).toBe("005Vy00000TpHNtIAN");
  });

  it("recomputes the checksum of an 18-character Id", () => {
    expect(toSalesforceId18("00Q5e00000AbCdEXXX")).toBe("00Q5e00000AbCdEEAV");
  });

  it("refuses other lengths", () => {
    expect(() => toSalesforceId18("00Q5e")).toThrow(/length/);
  });

  it("is still exported from the queue sync module", () => {
    expect(fromSyncDiff).toBe(toSalesforceId18);
  });
});

describe("normalizeSalesforceId", () => {
  it("normalizes 15 and 18 characters with the right prefix", () => {
    expect(normalizeSalesforceId("00Q5e00000AbCdE", SALESFORCE_ID_PREFIX.lead)).toBe("00Q5e00000AbCdEEAV");
    expect(normalizeSalesforceId(" 00Q5e00000AbCdEEAV ", "00Q")).toBe("00Q5e00000AbCdEEAV");
    // The checksum is compared without regard to case.
    expect(normalizeSalesforceId("00Q5e00000AbCdEeav", "00Q")).toBe("00Q5e00000AbCdEEAV");
    expect(normalizeSalesforceId("005Vy00000TpHNt", SALESFORCE_ID_PREFIX.user)).toBe("005Vy00000TpHNtIAN");
  });

  it("refuses a wrong checksum, a wrong prefix, bad characters and non-strings", () => {
    expect(normalizeSalesforceId("00Q5e00000AbCdEAAA", "00Q")).toBeNull();
    expect(normalizeSalesforceId("0015e00000AbCdEEAV", "00Q")).toBeNull();
    expect(normalizeSalesforceId("00Q5e00000AbCd!", "00Q")).toBeNull();
    expect(normalizeSalesforceId("00Q5e00000AbCd", "00Q")).toBeNull();
    expect(normalizeSalesforceId(42, "00Q")).toBeNull();
    expect(normalizeSalesforceId(null, "00Q")).toBeNull();
  });

  it("isSalesforceId18 accepts only stored (18-character) Ids", () => {
    expect(isSalesforceId18("00Q5e00000AbCdEEAV", "00Q")).toBe(true);
    expect(isSalesforceId18("00Q5e00000AbCdE", "00Q")).toBe(false);
    expect(isSalesforceId18("00Q5e00000AbCdEeav", "00Q")).toBe(false);
  });

  it("builds the input pattern per prefix", () => {
    expect(salesforceIdPattern("00T").test("00THp00000xYzAb")).toBe(true);
    expect(salesforceIdPattern("00T").test("00Q5e00000AbCdE")).toBe(false);
  });
});

describe("salesforceIdSchema", () => {
  const schema = salesforceIdSchema("00Q");

  it("outputs the 18-character form", () => {
    expect(schema.parse("00Q5e00000AbCdE")).toBe("00Q5e00000AbCdEEAV");
    expect(schema.parse("00Q5e00000AbCdEEAV")).toBe("00Q5e00000AbCdEEAV");
  });

  it("refuses a bad checksum and a wrong prefix with the message", () => {
    const bad = schema.safeParse("00Q5e00000AbCdEAAA");
    expect(bad.success).toBe(false);
    expect(bad.error?.issues[0]?.message).toMatch(/starts with 00Q/);
    expect(schema.safeParse("00Tbad").success).toBe(false);
  });
});
