import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";
import type { SessionUser } from "@/server/auth/session";
import type { withSessionUser } from "@/server/db/client";

/**
 * Web code (src/app) runs user-scoped queries through withSessionUser(user, ...), which accepts
 * only the signed-in SessionUser, so that an admin who is signed in as the user ("Sign in as")
 * is recorded on every audit entry the request writes. withUser(), which also accepts a bare
 * user id, is not used there:
 * - the compiler refuses anything but a SessionUser for withSessionUser() (checked below by
 *   `pnpm typecheck`);
 * - ESLint refuses importing withUser under src/app under any name (eslint.config.mjs);
 * - this test refuses any mention of withUser under src/app.
 */
const ROOT = join(__dirname, "../..");
const APP_DIR = join(ROOT, "src/app");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

describe("withUser() in src/app", () => {
  it("is never referenced", () => {
    const offending = sourceFiles(APP_DIR)
      .filter((file) => /\bwithUser\b/.test(readFileSync(file, "utf8")))
      .map((file) => relative(ROOT, file));
    expect(offending).toEqual([]);
  });

  it("cannot be imported under any name (ESLint)", async () => {
    const eslint = new ESLint({ cwd: ROOT });
    const filePath = join(APP_DIR, "(app)/zz-probe/_actions.ts");
    const restricted = async (code: string) => {
      const [result] = await eslint.lintText(code, { filePath });
      expect(result.messages.filter((m) => m.fatal), code).toEqual([]);
      return result.messages.some((m) => m.ruleId === "no-restricted-imports");
    };
    for (const code of [
      `import { withUser } from "@/server/db/client";\nexport const x = withUser;\n`,
      `import { withUser as w } from "@/server/db/client";\nexport const x = w;\n`,
      `import * as db from "@/server/db/client";\nexport const x = db;\n`,
      `import { withUser } from "../../../server/db/client";\nexport const x = withUser;\n`,
      `export { withUser } from "@/server/db/client";\n`,
    ]) {
      expect(await restricted(code), code).toBe(true);
    }
    expect(await restricted(`import { withSessionUser, service, type Tx } from "@/server/db/client";\nexport const x: [unknown, unknown, Tx?] = [withSessionUser, service];\n`)).toBe(false);
  }, 60_000);

  it("is replaced by withSessionUser, which takes only a SessionUser (checked by pnpm typecheck)", () => {
    // Never called: each @ts-expect-error fails `pnpm typecheck` if the call it marks compiles.
    const checks = async (run: typeof withSessionUser, user: SessionUser) => {
      const fn = async () => 1;
      const { id } = user;
      const me = user.id;
      const helper = (who: string) =>
        // @ts-expect-error an id passed through a helper
        run(who, fn);
      await run(user, fn);
      // @ts-expect-error a bare id
      await run(user.id, fn);
      // @ts-expect-error a destructured id
      await run(id, fn);
      // @ts-expect-error an id copied to a variable
      await run(me, fn);
      // @ts-expect-error a wrapped id
      await run(String(user.id), fn);
      // @ts-expect-error an id cast to string
      await run(user.id as string, fn);
      // @ts-expect-error an indexed id
      await run(user["id"], fn);
      // @ts-expect-error an actor object without the rest of the signed-in user
      await run({ id: user.id, impersonator: user.impersonator }, fn);
      await helper(user.id);
    };
    expect(typeof checks).toBe("function");
  });
});
