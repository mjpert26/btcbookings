import "server-only";
import type { ToolDef } from "@/server/mcp/tool-def";

/**
 * MCP tools of work package G (time off API): list_time_off (READ), add_time_off (WRITE) and
 * remove_time_off (DESTRUCTIVE). Listed by src/server/mcp/tools.ts; define each with tool()
 * from src/server/mcp/tool-def.ts.
 */
export const TIME_OFF_TOOLS: ToolDef[] = [];
