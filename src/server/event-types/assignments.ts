import "server-only";
import { outlookOrgConnectionOn } from "@/server/graph/org-access";
import { withUser, type DbActor, type Tx } from "@/server/db/client";
import { writeAudit } from "@/server/audit";

/**
 * Who a shared meeting type is assigned to (app.event_type_assignments). Admins assign and
 * unassign people and turn an assignment on or off; the meeting type's settings are the same
 * for everyone. Runs as the signed-in user under RLS (only admins write assignments) and
 * audits every change in the same transaction.
 */

export class AssignmentError extends Error {
  constructor(
    readonly code: "forbidden" | "not_found" | "not_shared" | "inactive_user" | "slug_taken" | "not_assigned",
    message: string,
  ) {
    super(message);
    this.name = "AssignmentError";
  }
}

export type Assignment = {
  userId: string;
  name: string;
  email: string;
  slug: string;
  userActive: boolean;
  isActive: boolean;
  calendarHealthy: boolean;
};

async function assertAdmin(tx: Tx): Promise<void> {
  const [r] = await tx<{ ok: boolean }[]>`select app.is_admin() as ok`;
  if (!r?.ok) throw new AssignmentError("forbidden", "Only admins change who a meeting type is assigned to.");
}

async function sharedType(tx: Tx, eventTypeId: string): Promise<{ id: string; name: string; slug: string; language: string }> {
  const [et] = await tx<{ id: string; name: string; slug: string; language: string; owner_user_id: string | null; team_id: string | null }[]>`
    select id, name, slug, language, owner_user_id, team_id from app.event_types where id = ${eventTypeId}
  `;
  if (!et) throw new AssignmentError("not_found", "Meeting type not found.");
  if (et.owner_user_id || et.team_id) throw new AssignmentError("not_shared", "Only meeting types are assigned to people.");
  return et;
}

/** People assigned to a shared meeting type, by name. */
export async function listAssignments(tx: Tx, eventTypeId: string): Promise<Assignment[]> {
  const orgOn = await outlookOrgConnectionOn();
  return tx<Assignment[]>`
    select u.id as "userId", u.name, u.email::text as email, u.slug, u.is_active as "userActive", a.is_active as "isActive",
           app.calendar_connected(u.id, ${orgOn}) as "calendarHealthy"
    from app.event_type_assignments a
    join app.users u on u.id = a.user_id
    where a.event_type_id = ${eventTypeId}
    order by u.name, u.email
  `;
}

/** Active people not yet assigned to the meeting type, for the "Add person" picker. */
export async function assignableUsers(tx: Tx, eventTypeId: string): Promise<{ id: string; name: string; email: string }[]> {
  return tx<{ id: string; name: string; email: string }[]>`
    select u.id, u.name, u.email::text as email from app.users u
    where u.is_active
      and not exists (select 1 from app.event_type_assignments a where a.event_type_id = ${eventTypeId} and a.user_id = u.id)
    order by u.name, u.email
  `;
}

/**
 * Assigns a person (assignment on). A person whose own active personal page already uses the
 * slug in that language cannot be assigned: /{person}/{slug} would keep showing that page.
 */
export async function assignPerson(actor: DbActor, eventTypeId: string, userId: string): Promise<{ name: string }> {
  return withUser(actor, async (tx) => {
    await assertAdmin(tx);
    const et = await sharedType(tx, eventTypeId);
    const [user] = await tx<{ id: string; name: string; is_active: boolean }[]>`select id, name, is_active from app.users where id = ${userId}`;
    if (!user?.is_active) throw new AssignmentError("inactive_user", "Choose an active person.");
    const [clash] = await tx<{ id: string }[]>`
      select id from app.event_types
      where owner_user_id = ${userId} and slug = ${et.slug} and language = ${et.language} and is_active
    `;
    if (clash) {
      throw new AssignmentError(
        "slug_taken",
        `${user.name} has an active personal booking page at the same address. Turn that page off first.`,
      );
    }
    const rows = await tx<{ user_id: string }[]>`
      insert into app.event_type_assignments (event_type_id, user_id, is_active, created_by)
      values (${eventTypeId}, ${userId}, true, app.current_user_id())
      on conflict (event_type_id, user_id) do nothing
      returning user_id
    `;
    if (rows.length) {
      await writeAudit(tx, {
        actorUserId: typeof actor === "string" ? actor : actor.id,
        action: "event_type.assign",
        entityType: "event_type",
        entityId: eventTypeId,
        after: { userId, name: user.name, meetingType: et.name, isActive: true },
      });
    }
    return { name: user.name };
  });
}

/** Turns an assignment on or off. Returns the person's name, or throws when not assigned. */
export async function setAssignmentActive(actor: DbActor, eventTypeId: string, userId: string, on: boolean): Promise<{ name: string; changed: boolean }> {
  return withUser(actor, async (tx) => {
    await assertAdmin(tx);
    const et = await sharedType(tx, eventTypeId);
    const [before] = await tx<{ is_active: boolean; name: string }[]>`
      select a.is_active, u.name from app.event_type_assignments a join app.users u on u.id = a.user_id
      where a.event_type_id = ${eventTypeId} and a.user_id = ${userId}
      for update of a
    `;
    if (!before) throw new AssignmentError("not_assigned", "That person is not assigned to this meeting type.");
    if (before.is_active === on) return { name: before.name, changed: false };
    await tx`update app.event_type_assignments set is_active = ${on} where event_type_id = ${eventTypeId} and user_id = ${userId}`;
    await writeAudit(tx, {
      actorUserId: typeof actor === "string" ? actor : actor.id,
      action: on ? "event_type.assignment_on" : "event_type.assignment_off",
      entityType: "event_type",
      entityId: eventTypeId,
      before: { userId, name: before.name, isActive: before.is_active },
      after: { userId, name: before.name, meetingType: et.name, isActive: on },
    });
    return { name: before.name, changed: true };
  });
}

/**
 * Removes a person from the meeting type. Their bookings keep the meeting type and host; their
 * address for it stops working.
 */
export async function unassignPerson(actor: DbActor, eventTypeId: string, userId: string): Promise<{ name: string }> {
  return withUser(actor, async (tx) => {
    await assertAdmin(tx);
    const et = await sharedType(tx, eventTypeId);
    const [row] = await tx<{ is_active: boolean; name: string }[]>`
      delete from app.event_type_assignments a using app.users u
      where a.event_type_id = ${eventTypeId} and a.user_id = ${userId} and u.id = a.user_id
      returning a.is_active, u.name
    `;
    if (!row) throw new AssignmentError("not_assigned", "That person is not assigned to this meeting type.");
    await writeAudit(tx, {
      actorUserId: typeof actor === "string" ? actor : actor.id,
      action: "event_type.unassign",
      entityType: "event_type",
      entityId: eventTypeId,
      before: { userId, name: row.name, meetingType: et.name, isActive: row.is_active },
    });
    return { name: row.name };
  });
}
