import "server-only";
import type { ToolDef } from "@/server/mcp/tool-def";

/**
 * MCP tools of work package H (merchant no-shows): mark_merchant_no_show and
 * undo_merchant_no_show (WRITE). Listed by src/server/mcp/tools.ts; define each with tool()
 * from src/server/mcp/tool-def.ts.
 */
export const MERCHANT_NO_SHOW_TOOLS: ToolDef[] = [];
