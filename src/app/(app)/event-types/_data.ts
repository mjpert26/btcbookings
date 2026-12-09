import "server-only";
import type { Tx } from "@/server/db/client";
import type { EventTypeBundle, EventTypeQuestionRow, EventTypeRow, EventTypeSfSettingsRow } from "@/server/scheduling/resolve";

export type HostRow = {
  team_member_id: string;
  is_required: boolean;
  weight_override: number | null;
  priority_tier_override: number | null;
};

export type TeamMemberOption = {
  id: string;
  name: string;
  email: string;
  status: string;
  weight: number;
  priority_tier: number;
};

const ET_COLUMNS = [
  "id", "owner_user_id", "team_id", "slug", "language", "parent_event_type_id", "overrides", "name", "description",
  "durations", "default_duration", "location_type", "location_detail", "schedule_id", "buffer_before_min",
  "buffer_after_min", "min_notice_min", "max_per_day", "booking_window_days", "slot_interval_min", "scheduling_mode",
  "rr_strategy", "rr_sticky_returning_invitee", "reminder_offsets_min", "is_active", "is_listed", "brand_accent",
  // Reminder settings (read by toFormValues; not part of EventTypeRow).
  "merchant_reminder_channels", "agent_reminder_channels", "agent_reminder_offsets_min",
] as const;

export async function loadBundle(tx: Tx, id: string): Promise<EventTypeBundle<HostRow> | null> {
  const [eventType] = await tx<EventTypeRow[]>`select ${tx(ET_COLUMNS as unknown as string[])} from app.event_types where id = ${id}`;
  if (!eventType) return null;
  const questions = await tx<EventTypeQuestionRow[]>`
    select id, event_type_id, key, type, label, options, required, position
    from app.event_type_questions where event_type_id = ${id} order by position, key
  `;
  // RLS returns no row for non-admins, so sfSettings is null for them.
  const [sfSettings] = await tx<EventTypeSfSettingsRow[]>`
    select event_type_id, create_sf_lead, field_mapping, static_values, campaign_id, owner_mode, owner_fixed_id, lead_mode
    from app.event_type_sf_settings where event_type_id = ${id}
  `;
  const hosts = await tx<HostRow[]>`
    select team_member_id, is_required, weight_override, priority_tier_override
    from app.event_type_hosts where event_type_id = ${id}
  `;
  return { eventType, questions, sfSettings: sfSettings ?? null, hosts };
}

export async function canWrite(tx: Tx, id: string): Promise<boolean> {
  const [r] = await tx<{ ok: boolean }[]>`select app.can_write_event_type(${id}) as ok`;
  return Boolean(r?.ok);
}

export async function teamMembers(tx: Tx, teamId: string): Promise<TeamMemberOption[]> {
  return tx<TeamMemberOption[]>`
    select tm.id, coalesce(u.name, tm.email) as name, tm.email, tm.status, tm.weight, tm.priority_tier
    from app.team_members tm left join app.users u on u.id = tm.user_id
    where tm.team_id = ${teamId}
    order by coalesce(u.name, tm.email)
  `;
}

/**
 * Schedules a page can use. A meeting type (onlyCurrent) offers none beyond the one it has: each
 * person's default schedule applies. A personal page offers its owner's schedules (an admin editing
 * someone's page sees that person's, not their own); a team page offers the team's and the
 * signed-in user's. The page's current schedule is always included, so saving never drops it.
 */
export async function scheduleOptions(
  tx: Tx,
  page: { ownerUserId: string | null; teamId: string | null; scheduleId?: string | null; onlyCurrent?: boolean },
): Promise<{ id: string; name: string; owner: string }[]> {
  if (page.onlyCurrent) {
    return page.scheduleId
      ? tx<{ id: string; name: string; owner: string }[]>`
          select s.id, s.name, coalesce(t.name, u.name, '') as owner
          from app.availability_schedules s
          left join app.teams t on t.id = s.owner_team_id
          left join app.users u on u.id = s.owner_user_id
          where s.id = ${page.scheduleId}
        `
      : [];
  }
  return tx<{ id: string; name: string; owner: string }[]>`
    select s.id, s.name, coalesce(t.name, u.name, '') as owner
    from app.availability_schedules s
    left join app.teams t on t.id = s.owner_team_id
    left join app.users u on u.id = s.owner_user_id
    where ${page.ownerUserId ? tx`s.owner_user_id = ${page.ownerUserId}` : tx`s.owner_user_id = app.current_user_id()`}
      ${page.teamId ? tx`or s.owner_team_id = ${page.teamId}` : tx``}
      ${page.scheduleId ? tx`or s.id = ${page.scheduleId}` : tx``}
    order by s.is_default desc, s.name
  `;
}

/** Active users an admin can create a booking page for, other than themselves. */
export async function ownerUserOptions(tx: Tx, exceptUserId: string): Promise<{ id: string; name: string; email: string }[]> {
  return tx<{ id: string; name: string; email: string }[]>`
    select id, name, email from app.users where is_active and id <> ${exceptUserId} order by name, email
  `;
}

/** Teams the current user may create team event types for (every team, for an admin). */
export async function manageableTeams(tx: Tx): Promise<{ id: string; name: string; slug: string }[]> {
  return tx<{ id: string; name: string; slug: string }[]>`
    select id, name, slug from app.teams where app.is_team_admin(id) order by name
  `;
}

/** Event type columns recorded in event_type.update audit entries (reminders have their own entry). */
const AUDITED_COLUMNS = [
  "name", "slug", "description", "brand_accent", "durations", "default_duration", "location_type", "location_detail",
  "schedule_id", "buffer_before_min", "buffer_after_min", "min_notice_min", "max_per_day", "booking_window_days",
  "slot_interval_min", "scheduling_mode", "rr_strategy", "rr_sticky_returning_invitee", "is_active", "is_listed", "overrides",
] as const;

/**
 * A snapshot of an event type's editable settings for audit diffs: the audited columns, the
 * booking questions keyed by question key, and team hosts keyed by member email. Compare two
 * snapshots with changedFields() so the entry holds only what changed.
 */
export async function auditSnapshot(tx: Tx, id: string): Promise<Record<string, unknown> | null> {
  const bundle = await loadBundle(tx, id);
  if (!bundle) return null;
  const et = bundle.eventType as unknown as Record<string, unknown>;
  const snap: Record<string, unknown> = {};
  for (const c of AUDITED_COLUMNS) snap[c] = et[c] ?? null;
  snap.questions = Object.fromEntries(
    bundle.questions.map((q) => [q.key, { type: q.type, label: q.label, required: q.required, options: q.options, position: q.position }]),
  );
  if (bundle.eventType.team_id) {
    const ids = bundle.hosts.map((h) => h.team_member_id);
    const members = ids.length
      ? await tx<{ id: string; email: string }[]>`select id, email from app.team_members where id = any(${ids}::uuid[])`
      : [];
    const email = new Map(members.map((m) => [m.id, m.email]));
    snap.hosts = Object.fromEntries(
      bundle.hosts
        .map((h) => [email.get(h.team_member_id) ?? h.team_member_id, { required: h.is_required, weightOverride: h.weight_override, priorityTierOverride: h.priority_tier_override }] as const)
        .sort(([a], [b]) => a.localeCompare(b)),
    );
  }
  return snap;
}
