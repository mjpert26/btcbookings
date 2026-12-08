import { describe, expect, it } from "vitest";
import { HOST_SWAP_TOOLS } from "@/server/mcp/tools-host-swap";
import { inputJsonSchema, TOOLS } from "@/server/mcp/tools";
import { openApiDocument } from "@/server/api/openapi";

/**
 * MCP tools and OpenAPI paths of the host swap (spec 2.6; C9): reassign_booking_host is
 * DESTRUCTIVE with openWorldHint and cannot force; check_host_availability is READ.
 */

const BOOKING = "3f1c2b8e-6a51-4f0e-9a43-6e1f6b2f5a10";
const USER = "9d2f7a43-1c55-4c47-8b7e-0f2a1e3d4c5b";

const byName = (name: string) => {
  const t = HOST_SWAP_TOOLS.find((x) => x.name === name);
  if (!t) throw new Error(`missing tool ${name}`);
  return t;
};

describe("host swap MCP tools", () => {
  it("are listed by TOOLS", () => {
    expect(HOST_SWAP_TOOLS.map((t) => t.name)).toEqual(["reassign_booking_host", "check_host_availability"]);
    for (const t of HOST_SWAP_TOOLS) expect(TOOLS).toContain(t);
  });

  it("make reassign_booking_host destructive and open-world, without force or reason", () => {
    const t = byName("reassign_booking_host");
    expect(t.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    const schema = inputJsonSchema(t) as { properties: Record<string, unknown>; required: string[] };
    expect(Object.keys(schema.properties).sort()).toEqual(["bookingId", "fromUserId", "idempotencyKey", "toUserId"]);
    expect(schema.required.sort()).toEqual(["bookingId", "toUserId"]);
    // A force sent anyway is dropped before the service sees it.
    const parsed = t.input.parse({ bookingId: BOOKING, toUserId: USER, force: true, reason: "Because" }) as Record<string, unknown>;
    expect(parsed).toEqual({ bookingId: BOOKING, toUserId: USER });
    expect(t.description).toMatch(/cannot assign anyway/i);
  });

  it("make check_host_availability read-only", () => {
    const t = byName("check_host_availability");
    expect(t.annotations).toEqual({ readOnlyHint: true, openWorldHint: false });
    const schema = inputJsonSchema(t) as { properties: Record<string, unknown>; required: string[] };
    expect(Object.keys(schema.properties).sort()).toEqual(["bookingId", "fromUserId", "userId"]);
    expect(schema.required.sort()).toEqual(["bookingId", "userId"]);
  });
});

describe("host swap OpenAPI paths", () => {
  it("describe the reassign body and the availability query", () => {
    const paths = openApiDocument().paths as Record<string, unknown>;
    const reassign = paths["/bookings/{id}/reassign"] as { post: { requestBody: { content: { "application/json": { schema: { properties: Record<string, unknown> } } } }; parameters: { name: string }[] } };
    expect(Object.keys(reassign.post.requestBody.content["application/json"].schema.properties).sort()).toEqual([
      "force",
      "fromUserId",
      "idempotencyKey",
      "reason",
      "toUserId",
    ]);
    expect(reassign.post.parameters.map((p) => p.name)).toEqual(["id"]);
    const availability = paths["/bookings/{id}/host-availability"] as { get: { parameters: { name: string; in: string; required: boolean }[] } };
    expect(availability.get.parameters.map((p) => [p.name, p.in, p.required])).toEqual([
      ["id", "path", true],
      ["userId", "query", true],
      ["fromUserId", "query", false],
    ]);
  });
});
