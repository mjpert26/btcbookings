import { describe, expect, it } from "vitest";
import { scheduleSchema } from "@/server/api/services/bookings";
import { inputJsonSchema, TOOLS } from "@/server/mcp/tools";
import { openApiDocument } from "@/server/api/openapi";

/**
 * The Lead Id an admin's API booking may carry (spec 4.1): the REST body, the MCP tool input and
 * the OpenAPI document all come from scheduleSchema.
 */

const LEAD15 = "00Q5e00000AbCdE";
const LEAD18 = "00Q5e00000AbCdEEAV";

const base = {
  eventTypeId: "11111111-1111-4111-8111-111111111111",
  start: "2026-12-20T15:00:00Z",
  invitee: { name: "Ana Ruiz", email: "ana@example.com", timezone: "America/New_York" },
};

describe("scheduleSchema salesforceLeadId", () => {
  it("is optional", () => {
    const parsed = scheduleSchema.parse(base);
    expect(parsed).not.toHaveProperty("salesforceLeadId");
  });

  it("normalizes 15 and 18 characters to the 18-character Id", () => {
    expect(scheduleSchema.parse({ ...base, salesforceLeadId: LEAD15 }).salesforceLeadId).toBe(LEAD18);
    expect(scheduleSchema.parse({ ...base, salesforceLeadId: LEAD18 }).salesforceLeadId).toBe(LEAD18);
    // The checksum is compared without regard to case.
    expect(scheduleSchema.parse({ ...base, salesforceLeadId: `${LEAD15}eav` }).salesforceLeadId).toBe(LEAD18);
    expect(scheduleSchema.parse({ ...base, salesforceLeadId: ` ${LEAD15} ` }).salesforceLeadId).toBe(LEAD18);
  });

  it("refuses a wrong prefix, a bad checksum and other shapes", () => {
    for (const bad of ["0015e00000AbCdE", "00Q5e00000AbCdEAAA", "00Q5e00000AbCd", "00Q5e00000AbCdE'", "", 42, null]) {
      const r = scheduleSchema.safeParse({ ...base, salesforceLeadId: bad });
      expect(r.success, String(bad)).toBe(false);
      expect(r.error?.issues[0].path, String(bad)).toEqual(["salesforceLeadId"]);
    }
  });
});

describe("MCP and OpenAPI", () => {
  it("schedule_meeting takes salesforceLeadId through the schema", () => {
    const t = TOOLS.find((x) => x.name === "schedule_meeting")!;
    const props = (inputJsonSchema(t) as { properties: Record<string, { type?: string; pattern?: string }> }).properties;
    expect(props.salesforceLeadId).toMatchObject({ type: "string", pattern: "^00Q[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$" });
  });

  it("list_bookings takes the salesforceLeadId filter", () => {
    const t = TOOLS.find((x) => x.name === "list_bookings")!;
    const props = (inputJsonSchema(t) as { properties: Record<string, unknown> }).properties;
    expect(props.salesforceLeadId).toMatchObject({ type: "string" });
  });

  it("POST /bookings documents salesforceLeadId", () => {
    const post = openApiDocument().paths["/bookings"].post as unknown as {
      requestBody: { content: { "application/json": { schema: { properties: Record<string, { pattern?: string }> } } } };
    };
    expect(post.requestBody.content["application/json"].schema.properties.salesforceLeadId).toMatchObject({
      pattern: "^00Q[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$",
    });
  });
});
