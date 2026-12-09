import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeTeamEventType } from "../helpers/booking-fixtures";
import { withUser, type Sql } from "@/server/db/client";
import { salesforceUserLinks, setSalesforceUserLink, SalesforceUserLinkError } from "@/server/salesforce/user-links";

/**
 * Admin-set Salesforce User overrides (spec 3.2, A20): app.salesforce_user_links, used by the
 * owner sync for people whose email differs between BTC and Salesforce.
 */

const SF_USER_15 = "005Vy00000TpHNt";
const SF_USER_18 = "005Vy00000TpHNtIAN";
const OTHER_SF_USER = "005Vy00000TpHNuIAN";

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

async function links() {
  return sql<{ user_id: string; sf_user_id: string; set_by: string | null }[]>`select user_id, sf_user_id, set_by from app.salesforce_user_links order by user_id`;
}

async function auditEntries() {
  return sql<{ actor_user_id: string; entity_type: string; entity_id: string; before: unknown; after: unknown; impersonator_user_id: string | null }[]>`
    select actor_user_id, entity_type, entity_id, before, after, impersonator_user_id from app.audit_log
    where action = 'user.salesforce_link' order by created_at, id
  `;
}

describe("setSalesforceUserLink", () => {
  it("sets a 15-character Id as 18 characters, replaces it and clears it, with an audit entry each time", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const rep = await makeUser(sql);

    expect(await setSalesforceUserLink(admin, rep.id, SF_USER_15)).toMatchObject({ changed: true, sfUserId: SF_USER_18 });
    expect(await links()).toEqual([{ user_id: rep.id, sf_user_id: SF_USER_18, set_by: admin.id }]);
    // Saving the same Id again changes nothing and writes nothing.
    expect(await setSalesforceUserLink(admin, rep.id, ` ${SF_USER_18} `)).toMatchObject({ changed: false, sfUserId: SF_USER_18 });
    expect(await setSalesforceUserLink(admin, rep.id, OTHER_SF_USER)).toMatchObject({ changed: true, sfUserId: OTHER_SF_USER });
    expect(await setSalesforceUserLink(admin, rep.id, null)).toMatchObject({ changed: true, sfUserId: null });
    expect(await links()).toEqual([]);
    expect(await setSalesforceUserLink(admin, rep.id, "")).toMatchObject({ changed: false, sfUserId: null });

    const audit = await auditEntries();
    expect(audit).toEqual([
      { actor_user_id: admin.id, entity_type: "user", entity_id: rep.id, before: { linked: false }, after: { linked: true }, impersonator_user_id: null },
      { actor_user_id: admin.id, entity_type: "user", entity_id: rep.id, before: { linked: true }, after: { linked: true, replaced: true }, impersonator_user_id: null },
      { actor_user_id: admin.id, entity_type: "user", entity_id: rep.id, before: { linked: true }, after: { linked: false }, impersonator_user_id: null },
    ]);
    // Managers can read the audit log; it never holds the Salesforce Id.
    expect(JSON.stringify(audit)).not.toMatch(/005Vy/);
  });

  it("refuses an Id that is not a Salesforce User Id", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const rep = await makeUser(sql);
    for (const bad of ["00Q5e00000AbCdEEAV", "005Vy00000TpHNtXXX", "005Vy", "005Vy00000TpHNtIAN1", "not an id"]) {
      await expect(setSalesforceUserLink(admin, rep.id, bad)).rejects.toMatchObject({ code: "invalid" });
    }
    expect(await links()).toEqual([]);
  });

  it("refuses an unknown user", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    await expect(setSalesforceUserLink(admin, "8a1c2b8e-6a51-4f0e-9a43-6e1f6b2f5a10", SF_USER_18)).rejects.toMatchObject({ code: "not_found" });
    await expect(setSalesforceUserLink(admin, "nope", SF_USER_18)).rejects.toMatchObject({ code: "not_found" });
  });

  it("is for admins only", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const manager = await makeUser(sql, { role: "manager" });
    const agent = await makeUser(sql);
    const teamAdmin = await makeUser(sql);
    const { teamId } = await makeTeamEventType(sql);
    await sql`insert into app.team_admins (team_id, user_id) values (${teamId}, ${teamAdmin.id})`;
    const rep = await makeUser(sql);

    for (const actor of [manager, agent, teamAdmin, { id: agent.id, impersonator: { id: admin.id } }]) {
      const err = await setSalesforceUserLink(actor, rep.id, SF_USER_18).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SalesforceUserLinkError);
      expect(err).toMatchObject({ code: "forbidden" });
    }
    expect(await links()).toEqual([]);
    expect(await auditEntries()).toEqual([]);
  });

  it("records the admin who is signed in as another admin", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const other = await makeUser(sql, { role: "admin" });
    const rep = await makeUser(sql);
    await setSalesforceUserLink({ id: other.id, impersonator: { id: admin.id } }, rep.id, SF_USER_18);
    expect(await auditEntries()).toEqual([
      expect.objectContaining({ actor_user_id: other.id, impersonator_user_id: admin.id, after: { linked: true } }),
    ]);
  });
});

describe("salesforceUserLinks", () => {
  it("reads the links of the given users in an admin's transaction only", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const manager = await makeUser(sql, { role: "manager" });
    const rep = await makeUser(sql);
    const other = await makeUser(sql);
    await setSalesforceUserLink(admin, rep.id, SF_USER_18);

    const seen = await withUser(admin.id, (tx) => salesforceUserLinks(tx, [rep.id, other.id]));
    expect([...seen.entries()]).toEqual([[rep.id, expect.objectContaining({ sfUserId: SF_USER_18, setBy: admin.id })]]);
    expect((await withUser(manager.id, (tx) => salesforceUserLinks(tx, [rep.id]))).size).toBe(0);
    expect((await withUser(rep.id, (tx) => salesforceUserLinks(tx, [rep.id]))).size).toBe(0);
    expect(await withUser(rep.id, (tx) => tx`select * from app.salesforce_user_links`)).toHaveLength(0);
    await expect(withUser(manager.id, (tx) => tx`insert into app.salesforce_user_links (user_id, sf_user_id) values (${other.id}, ${SF_USER_18})`)).rejects.toThrow(
      /row-level security/,
    );
  });
});
