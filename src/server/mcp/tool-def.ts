import "server-only";
import { z } from "zod";
import type { Capability } from "@/lib/permissions";
import type { Caller } from "@/server/api/context";

/**
 * The MCP tool definition and its helpers, shared by src/server/mcp/tools.ts and the feature
 * tool modules it lists (tools-host-swap.ts, tools-time-off.ts, tools-merchant-no-show.ts,
 * tools-rep-no-show.ts).
 */

export type ToolDef = {
  name: string;
  title: string;
  description: string;
  input: z.ZodType;
  capability?: Capability;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  run: (caller: Caller, args: never) => Promise<unknown>;
};

export const id = (what: string) => z.string().uuid().describe(`${what} id (UUID)`);

export function tool<S extends z.ZodType>(def: Omit<ToolDef, "input" | "run"> & { input: S; run: (caller: Caller, args: z.output<S>) => Promise<unknown> }): ToolDef {
  return def as unknown as ToolDef;
}

export const READ = { readOnlyHint: true, openWorldHint: false };
export const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
export const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
