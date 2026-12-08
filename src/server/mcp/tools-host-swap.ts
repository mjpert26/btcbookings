import "server-only";
import type { ToolDef } from "@/server/mcp/tool-def";

/**
 * MCP tools of work package B (host swap): reassign_booking_host (DESTRUCTIVE, openWorldHint,
 * no force or reason in its schema) and check_host_availability (READ). Listed by
 * src/server/mcp/tools.ts; define each with tool() from src/server/mcp/tool-def.ts.
 */
export const HOST_SWAP_TOOLS: ToolDef[] = [];
