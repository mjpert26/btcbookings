import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RESERVED_SLUGS, isReservedSlug } from "@/server/auth/slug";

const ROOT = path.resolve(__dirname, "../..");

/** The words in app.slug_is_reserved() of the shared meeting types migration. */
function sqlReserved(): string[] {
  const sql = readFileSync(path.join(ROOT, "supabase/migrations/20261209140000_shared_meeting_types.sql"), "utf8");
  const body = sql.slice(sql.indexOf("function app.slug_is_reserved"), sql.indexOf("]::text[]"));
  return [...body.matchAll(/'([a-z0-9_-]+)'/g)].map((m) => m[1]);
}

/** Static first path segments the app serves (route folders and route groups' children). */
function topLevelRoutes(): string[] {
  const app = path.join(ROOT, "src/app");
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (/^\(.*\)$/.test(entry.name)) walk(path.join(dir, entry.name));
      else if (!/^[[._]/.test(entry.name)) out.push(entry.name);
    }
  };
  walk(app);
  return out;
}

describe("reserved slugs", () => {
  it("matches app.slug_is_reserved() in the migration", () => {
    expect(sqlReserved().sort()).toEqual([...RESERVED_SLUGS].sort());
  });

  it("covers every top-level route, locale codes and the MCP rewrite", () => {
    for (const route of [...topLevelRoutes(), "mcp", "en", "es", "t", "b"]) {
      expect(isReservedSlug(route), route).toBe(true);
    }
  });
});
