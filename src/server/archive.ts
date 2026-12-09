import "server-only";
import type { Tx } from "@/server/db/client";
import { writeAudit } from "@/server/audit";

/**
 * Archiving teams and booking pages (migration 20261209150000_archive.sql). Archived rows stay in
 * the database and keep their bookings; the internal lists hide them unless "Show archived" is
 * chosen.
 *
 * - A booking page is archived with its language variants and turned off. The database keeps an
 *   archived page off (event_types_archived_check), so it is never bookable. Restoring clears the
 *   archive but leaves the page off; an admin turns it on.
 * - An archived team's public pages are not found; its booking pages are not changed.
 *
 * Callers check that the user is an admin and pass the transaction of withSessionUser(), so RLS
 * applies and the audit entry is written in the same transaction.
 */

export class ArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArchiveError";
  }
}

type Change = { actorUserId: string; ipHash?: string | null };

/** The result of an archive or restore: the row's name, and whether anything changed. Null when not found. */
export type ArchiveResult = { name: string; changed: boolean } | null;

export async function setEventTypeArchived(tx: Tx, id: string, archive: boolean, by: Change): Promise<ArchiveResult> {
  const [row] = await tx<{ name: string; parent_event_type_id: string | null; archived_at: Date | null }[]>`
    select name, parent_event_type_id, archived_at from app.event_types where id = ${id} for update
  `;
  if (!row) return null;
  if (row.parent_event_type_id) throw new ArchiveError("Archive or restore the English page; its variants follow it.");
  if (Boolean(row.archived_at) === archive) return { name: row.name, changed: false };

  // The page and its variants, with whether each was on (for the audit entry).
  const family = await tx<{ id: string; language: string; is_active: boolean }[]>`
    select id, language, is_active from app.event_types
    where id = ${id} or parent_event_type_id = ${id}
    order by (id = ${id}) desc, language
    for update
  `;
  if (archive) {
    await tx`
      update app.event_types
      set archived_at = now(), archived_by = ${by.actorUserId}, is_active = false, updated_at = now()
      where id = any(${family.map((f) => f.id)}::uuid[])
    `;
  } else {
    await tx`
      update app.event_types set archived_at = null, archived_by = null, updated_at = now()
      where id = any(${family.map((f) => f.id)}::uuid[])
    `;
  }
  const on = Object.fromEntries(family.map((f) => [f.language, f.is_active]));
  await writeAudit(tx, {
    actorUserId: by.actorUserId,
    action: archive ? "event_type.archive" : "event_type.restore",
    entityType: "event_type",
    entityId: id,
    before: { name: row.name, archived: !archive, ...(archive ? { active: on } : {}) },
    after: { archived: archive, ...(archive ? { active: Object.fromEntries(family.map((f) => [f.language, false])) } : {}) },
    ipHash: by.ipHash ?? null,
  });
  return { name: row.name, changed: true };
}

export async function setTeamArchived(tx: Tx, id: string, archive: boolean, by: Change): Promise<ArchiveResult> {
  const [row] = await tx<{ name: string; archived_at: Date | null }[]>`
    select name, archived_at from app.teams where id = ${id} for update
  `;
  if (!row) return null;
  if (Boolean(row.archived_at) === archive) return { name: row.name, changed: false };
  const updated = archive
    ? await tx`update app.teams set archived_at = now(), archived_by = ${by.actorUserId}, updated_at = now() where id = ${id} returning id`
    : await tx`update app.teams set archived_at = null, archived_by = null, updated_at = now() where id = ${id} returning id`;
  if (!updated.length) return null;
  await writeAudit(tx, {
    actorUserId: by.actorUserId,
    action: archive ? "team.archive" : "team.restore",
    entityType: "team",
    entityId: id,
    before: { name: row.name, archived: !archive },
    after: { archived: archive },
    ipHash: by.ipHash ?? null,
  });
  return { name: row.name, changed: true };
}
