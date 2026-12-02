import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { calendlySlugTarget } from "@/server/booking/load";

/** Calendly-form addresses (/{name}-bigthinkcapital, /{name}bigthinkcapital) and the slug they redirect to. */

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
});

describe("calendlySlugTarget", () => {
  it("strips the suffix when no user has the suffixed slug", async () => {
    expect(await calendlySlugTarget(sql, "jane-doe-bigthinkcapital")).toBe("jane-doe");
  });

  it("strips the suffix without a hyphen too, as the Calendly importer does", async () => {
    expect(await calendlySlugTarget(sql, "janebigthinkcapital")).toBe("jane");
    expect(await calendlySlugTarget(sql, "jane-doebigthinkcapital")).toBe("jane-doe");
  });

  it("never redirects a slug that a user has, active or not", async () => {
    const user = await makeUser(sql);
    await sql`update app.users set slug = 'jane-doe-bigthinkcapital', is_active = false where id = ${user.id}`;
    expect(await calendlySlugTarget(sql, "jane-doe-bigthinkcapital")).toBeNull();
    const other = await makeUser(sql);
    await sql`update app.users set slug = 'janebigthinkcapital' where id = ${other.id}`;
    expect(await calendlySlugTarget(sql, "janebigthinkcapital")).toBeNull();
  });

  it("ignores other slugs and anything that is not a valid slug", async () => {
    for (const slug of [
      "jane-doe",
      "bigthinkcapital",
      "-bigthinkcapital",
      "jane--bigthinkcapital",
      "Jane-Doe-bigthinkcapital",
      "JaneBigThinkCapital",
      "jane-doe-bigthinkcapital-2",
      "janebigthinkcapital2",
    ]) {
      expect(await calendlySlugTarget(sql, slug), slug).toBeNull();
    }
  });
});
