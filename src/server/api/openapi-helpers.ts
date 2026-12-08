import "server-only";
import { z } from "zod";

/**
 * Building blocks of the OpenAPI document (src/server/api/openapi.ts), shared with the feature
 * path modules it lists (openapi-host-swap.ts, openapi-time-off.ts,
 * openapi-merchant-no-show.ts, openapi-rep-no-show.ts). Schemas come from the same zod
 * schemas the endpoints validate with.
 */

export function schema(s: z.ZodType): Record<string, unknown> {
  const out = z.toJSONSchema(s, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  delete out.$schema;
  return out;
}

export function queryParams(s: z.ZodObject): Record<string, unknown>[] {
  return Object.entries(s.shape).map(([name, field]) => ({ name, in: "query", required: false, schema: schema(field as z.ZodType) }));
}

export const idParam = (name: string, what: string) => ({ name, in: "path", required: true, description: `${what} id`, schema: { type: "string", format: "uuid" } });
export const json = (s: z.ZodType) => ({ required: true, content: { "application/json": { schema: schema(s) } } });
export const ok = (description: string) => ({
  description,
  content: { "application/json": { schema: { type: "object", properties: { data: {} } } } },
});
export const errors = {
  "400": { $ref: "#/components/responses/Error" },
  "401": { $ref: "#/components/responses/Error" },
  "403": { $ref: "#/components/responses/Error" },
  "404": { $ref: "#/components/responses/Error" },
  "409": { $ref: "#/components/responses/Error" },
  "429": { $ref: "#/components/responses/Error" },
};

/** OpenAPI paths keyed by path, relative to /api/v1. */
export type OpenApiPaths = Record<string, Record<string, unknown>>;
