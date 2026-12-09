/** The query parameter value that lists only archived rows (`?archived=1`). */
export const ARCHIVED_PARAM = "1";

/** Whether the list's searchParams ask for archived rows. */
export function showsArchived(sp: { archived?: string | string[] }): boolean {
  return sp.archived === ARCHIVED_PARAM;
}

/**
 * Rows for an internal list: without `showArchived` the rows that are not archived, with it
 * only the archived ones. `archivedCount` is the number of archived rows either way.
 */
export function filterArchived<T extends { archived_at: Date | string | null }>(
  rows: T[],
  showArchived: boolean,
): { rows: T[]; archivedCount: number } {
  const archivedCount = rows.filter((r) => r.archived_at).length;
  return { rows: rows.filter((r) => Boolean(r.archived_at) === showArchived), archivedCount };
}
