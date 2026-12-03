import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Web code passes the signed-in user to withUser(), never a bare id, so that an admin who is
 * signed in as the user ("Sign in as") is recorded on every audit entry the request writes.
 */
const APP_DIR = join(__dirname, "../../src/app");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

/** The first argument of every withUser( call in `source`. */
function withUserFirstArguments(source: string): string[] {
  return [...source.matchAll(/\bwithUser\(\s*([^,()]+?)\s*,/g)].map((m) => m[1]);
}

/** A bare id: a property ending in .id, a variable named like userId, or a string literal. */
const BARE_ID = /(\.id|Id)$|^["'`]/;

describe("withUser() in src/app", () => {
  it("recognizes the forms it rejects", () => {
    expect(withUserFirstArguments("await withUser(user.id, (tx) => x); withUser(\n  userId,\n  fn)")).toEqual(["user.id", "userId"]);
    expect(["user.id", "viewer.id", "userId", "'abc'"].filter((a) => BARE_ID.test(a))).toHaveLength(4);
    expect(["user", "viewer", "admin", "actor"].filter((a) => BARE_ID.test(a))).toEqual([]);
  });

  it("is never called with a bare user id", () => {
    const offending: string[] = [];
    for (const file of sourceFiles(APP_DIR)) {
      for (const arg of withUserFirstArguments(readFileSync(file, "utf8"))) {
        if (BARE_ID.test(arg)) offending.push(`${relative(APP_DIR, file)}: withUser(${arg}, ...)`);
      }
    }
    expect(offending).toEqual([]);
  });
});
