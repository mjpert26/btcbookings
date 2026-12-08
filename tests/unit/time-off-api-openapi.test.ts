import { describe, expect, it } from "vitest";
import { openApiDocument } from "@/server/api/openapi";
import { timeOffPaths } from "@/server/api/openapi-time-off";

/** The time off paths of the OpenAPI document (spec 5, contract C9). */

type Operation = {
  summary: string;
  parameters?: { name: string; in: string; required?: boolean }[];
  requestBody?: { content: { "application/json": { schema: { properties: Record<string, unknown>; required: string[]; additionalProperties?: boolean } } } };
  responses: Record<string, unknown>;
};

describe("timeOffPaths", () => {
  it("are listed by the OpenAPI document", () => {
    const paths = openApiDocument().paths as Record<string, unknown>;
    expect(Object.keys(paths)).toEqual(expect.arrayContaining(["/time-off", "/time-off/{id}"]));
    expect(paths["/time-off"]).toEqual(timeOffPaths()["/time-off"]);
    expect(paths["/time-off/{id}"]).toEqual(timeOffPaths()["/time-off/{id}"]);
  });

  it("describe GET /time-off with its query parameters", () => {
    const get = timeOffPaths()["/time-off"].get as Operation;
    expect(get.parameters!.map((p) => `${p.in}:${p.name}`).sort()).toEqual(["query:limit", "query:offset", "query:userId"]);
    expect(Object.keys(get.responses)).toEqual(expect.arrayContaining(["200", "400", "401", "403"]));
  });

  it("describe POST /time-off with the strict body, 201, the replay 200 and the 404 and 409 errors", () => {
    const post = timeOffPaths()["/time-off"].post as Operation;
    const schema = post.requestBody!.content["application/json"].schema;
    expect(Object.keys(schema.properties).sort()).toEqual(["allDay", "endDate", "endTime", "idempotencyKey", "note", "startDate", "startTime", "userId"]);
    expect(schema.required.sort()).toEqual(["allDay", "startDate", "userId"]);
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(post.responses)).toEqual(expect.arrayContaining(["200", "201", "400", "403", "404", "409"]));
  });

  it("describe DELETE /time-off/{id} with 204 and 404", () => {
    const del = timeOffPaths()["/time-off/{id}"].delete as Operation;
    expect(del.parameters).toEqual([expect.objectContaining({ name: "id", in: "path", required: true })]);
    expect(Object.keys(del.responses)).toEqual(expect.arrayContaining(["204", "404"]));
  });
});
