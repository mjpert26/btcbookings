import "server-only";
import { outlookOrgConnectionOn } from "@/server/graph/org-access";
import { DateTime } from "luxon";
import type { Db } from "@/server/db/client";
import { isLocale, pickLocalized, type Locale } from "@/i18n/locales";
import {
  defaultSlotInterval,
  resolveVariant,
  type BusyBlock,
  type DateOverride,
  type EventTypeBundle,
  type EventTypeQuestionRow,
  type EventTypeRow,
  type EventTypeSfSettingsRow,
  type HostAvailabilityInput,
  type Interval,
  type Range,
  type ResolvedEventType,
  type Schedule,
  type SlotSettings,
  type Weekday,
  type WeeklyRules,
} from "@/server/scheduling";
import { parseOptions, slugSchema } from "@/server/booking/validation";
import { loadTimeOffRanges } from "@/server/time-off";
import { smsChannelsAvailable } from "@/server/sms/readiness";
import type {
  LiveBusyBlock,
  OwnerRef,
  PublicEventCard,
  PublicEventType,
  PublicQuestion,
} from "@/server/booking/types";

/**
 * Loading for the public booking engine. Runs with the service connection (RLS bypassed),
 * so every query selects only the columns it needs, and only public-safe fields leave
 * this module through the Public* types.
 *
 * Availability model (documented decision):
 * - Individual event types: the event type's schedule_id, or the owner's default schedule
 *   when none is set. No second intersection is applied.
 * - Team event types: the event type's schedule (when set) intersected with each host's
 *   default user schedule. A team event without a schedule places no restriction of its
 *   own, so each host's working hours decide. A host with no default schedule uses the
 *   BTC default template (America/New_York, Mon-Fri 09:30-18:30).
 * - Host pool: active team members (status 'active') with an active app user. When the
 *   event type has event_type_hosts rows, only those members, with their weight and tier
 *   overrides. Paused and pending members are not in the pool at all, so they never
 *   block a collective event. Eligibility additionally requires a usable calendar: a healthy
 *   delegated connection or the Outlook organization connection (app.calendar_connected).
 * - Busy blocks that belong to the app's own bookings (busy_blocks.booking_id set) are
 *   ignored; active booking_hosts rows are authoritative for those.
 * - Time off (app.time_off) blocks a host on every event type, like an Outlook busy event
 *   whose status is always in the host's unavailable set. Only user_id, starts_at and
 *   ends_at are read.
 */

export type Owner =
  | { kind: "user"; id: string; slug: string; name: string; photoUrl: string | null; timezone: string }
  | { kind: "team"; id: string; slug: string; name: string; description: string | null };

export type EventHostRow = {
  team_member_id: string;
  is_required: boolean;
  weight_override: number | null;
  priority_tier_override: number | null;
};

/** The one person a page is booked with when the row itself does not name them. */
export type FixedHost = { id: string; slug: string; name: string; photoUrl: string | null; timezone: string };

export type LoadedEventType = {
  owner: Owner;
  /** The event type row that was addressed (the variant, when it is one). */
  resolved: ResolvedEventType<EventHostRow>;
  /**
   * Shared meeting types (no owner, no team): the assigned person the page is booked with
   * (owner is that person too). Team types addressed as /{team}/{person}: that member, the only
   * host in the pool. Null or absent otherwise.
   */
  fixedHost?: FixedHost | null;
};

/** A shared meeting type: defined once, assigned to people (app.event_type_assignments). */
export function isSharedRow(et: { owner_user_id: string | null; team_id: string | null }): boolean {
  return !et.owner_user_id && !et.team_id;
}

/**
 * The single host of an individual booking: the owner of a personal page, or the assigned
 * person of a shared meeting type. Null for team pages (also when a member is pinned).
 */
export function individualHostId(loaded: LoadedEventType): string | null {
  const et = loaded.resolved.eventType;
  if (et.team_id) return null;
  return et.owner_user_id ?? loaded.fixedHost?.id ?? null;
}

/** The member a team page is booked with (/{team}/{person}), or null. */
export function pinnedMemberId(loaded: LoadedEventType): string | null {
  return loaded.resolved.eventType.team_id ? (loaded.fixedHost?.id ?? null) : null;
}

/** Pool member with what the engine needs plus display data. */
export type PoolHost = {
  userId: string;
  teamMemberId: string | null;
  name: string;
  photoUrl: string | null;
  timezone: string;
  eligible: boolean;
  isRequired: boolean;
  weight: number;
  priorityTier: number;
  rrAssignmentCount: number;
  rrLastAssignedAt: number | null;
  dailyCap: number | null;
  unavailableShowAs: string[];
};

const DEFAULT_SHOW_AS = ["busy", "tentative", "oof"];
const WEEKDAYS: Weekday[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const DAY_MS = 86_400_000;

const EVENT_COLUMNS = [
  "id", "owner_user_id", "team_id", "slug", "language", "parent_event_type_id", "overrides",
  "name", "description", "durations", "default_duration", "location_type", "location_detail",
  "schedule_id", "buffer_before_min", "buffer_after_min", "min_notice_min", "max_per_day",
  "booking_window_days", "slot_interval_min", "scheduling_mode", "rr_strategy",
  "rr_sticky_returning_invitee", "reminder_offsets_min", "is_active", "is_listed", "brand_accent",
] as const;

export const DEFAULT_TEMPLATE: Schedule = {
  timezone: "America/New_York",
  weekly: {
    mon: [{ start: "09:30", end: "18:30" }],
    tue: [{ start: "09:30", end: "18:30" }],
    wed: [{ start: "09:30", end: "18:30" }],
    thu: [{ start: "09:30", end: "18:30" }],
    fri: [{ start: "09:30", end: "18:30" }],
    sat: [],
    sun: [],
  },
  overrides: [],
};

export async function findOwner(db: Db, ref: OwnerRef): Promise<Owner | null> {
  if (ref.kind === "user") {
    const [u] = await db<{ id: string; slug: string; name: string; photo_url: string | null; timezone: string }[]>`
      select id, slug, name, photo_url, timezone from app.users where slug = ${ref.slug} and is_active
    `;
    return u ? { kind: "user", id: u.id, slug: u.slug, name: u.name, photoUrl: u.photo_url, timezone: u.timezone } : null;
  }
  const [t] = await db<{ id: string; slug: string; name: string; description: string | null }[]>`
    select id, slug, name, description from app.teams where slug = ${ref.slug} and archived_at is null
  `;
  return t ? { kind: "team", ...t } : null;
}

type UserRow = { id: string; slug: string; name: string; photo_url: string | null; timezone: string };

function userOwner(u: UserRow): Owner {
  return { kind: "user", id: u.id, slug: u.slug, name: u.name, photoUrl: u.photo_url, timezone: u.timezone };
}

function fixedHostOf(u: UserRow): FixedHost {
  return { id: u.id, slug: u.slug, name: u.name, photoUrl: u.photo_url, timezone: u.timezone };
}

/**
 * Calendly profile slugs end in "-bigthinkcapital" or "bigthinkcapital"; BTC Scheduler user
 * slugs drop either form, as the Calendly importer does (userSlugFromCalendly in
 * import/calendly/map.ts).
 */
const CALENDLY_SLUG_SUFFIX = /-?bigthinkcapital$/;

/**
 * The user slug that a Calendly-form slug ("jane-doe-bigthinkcapital" or
 * "janebigthinkcapital") stands for: the slug without the suffix. Null when the slug is not
 * in that form, or when a user (active or not) has the suffixed slug itself, so a real
 * address is never redirected.
 */
export async function calendlySlugTarget(db: Db, slug: string): Promise<string | null> {
  if (!slugSchema.safeParse(slug).success) return null;
  const target = slug.replace(CALENDLY_SLUG_SUFFIX, "");
  if (target === slug || !slugSchema.safeParse(target).success) return null;
  const taken = await db`select 1 from app.users where slug = ${slug}`;
  return taken.length ? null : target;
}

async function loadBundle(db: Db, row: EventTypeRow): Promise<EventTypeBundle<EventHostRow>> {
  const [questions, sf, hosts] = await Promise.all([
    db<EventTypeQuestionRow[]>`
      select id, event_type_id, key, type, label, options, required, position
      from app.event_type_questions where event_type_id = ${row.id} order by position, key
    `,
    db<EventTypeSfSettingsRow[]>`
      select event_type_id, create_sf_lead, field_mapping, static_values, campaign_id, owner_mode, owner_fixed_id, lead_mode
      from app.event_type_sf_settings where event_type_id = ${row.id}
    `,
    db<EventHostRow[]>`
      select team_member_id, is_required, weight_override, priority_tier_override
      from app.event_type_hosts where event_type_id = ${row.id}
    `,
  ]);
  return { eventType: row, questions: [...questions], sfSettings: sf[0] ?? null, hosts: [...hosts] };
}

async function eventRowById(db: Db, id: string): Promise<EventTypeRow | null> {
  const [row] = await db<EventTypeRow[]>`select ${db(EVENT_COLUMNS as unknown as string[])} from app.event_types where id = ${id}`;
  return row ?? null;
}

/** Resolves a row against its parent (when it is a variant). */
export async function resolveRow(db: Db, row: EventTypeRow): Promise<ResolvedEventType<EventHostRow>> {
  const child = await loadBundle(db, row);
  if (!row.parent_event_type_id) return resolveVariant(null, child);
  const parentRow = await eventRowById(db, row.parent_event_type_id);
  if (!parentRow) return resolveVariant(null, child);
  const parent = await loadBundle(db, parentRow);
  return resolveVariant(parent, child);
}

/**
 * Loads an active event type by public address. Secret (unlisted) event types are
 * returned too: they are reachable by direct URL, just not listed.
 *
 * - user: the person's active personal page with that slug, else the active shared meeting type
 *   with that slug assigned to them (assignment on), booked with them. When the person had a
 *   personal page with that slug that was merged into a meeting type, only that meeting type is
 *   considered (it moves to the meeting type's slug when that differs).
 * - team: the team's active page with that slug. With `memberSlug`, only a round-robin page
 *   whose host pool includes that active member, booked with that member only.
 */
export async function loadPublicEventType(
  db: Db,
  ref: OwnerRef,
  eventSlug: string,
  language: string,
): Promise<LoadedEventType | null> {
  if (!isLocale(language)) return null;
  const owner = await findOwner(db, ref);
  if (!owner) return null;
  if (owner.kind === "user") {
    const [row] = await db<EventTypeRow[]>`
      select ${db(EVENT_COLUMNS as unknown as string[])} from app.event_types
      where owner_user_id = ${owner.id} and slug = ${eventSlug} and language = ${language} and is_active
    `;
    if (row) return { owner, resolved: await resolveRow(db, row) };
    // An old address of this person that was merged into a meeting type keeps meaning that
    // meeting type, even when another meeting type assigned to them now uses the same slug.
    const [merged] = await db<{ target_id: string; target_slug: string }[]>`
      select t.id as target_id, t.slug as target_slug
      from app.event_types old join app.event_types t on t.id = old.merged_into_event_type_id
      where old.owner_user_id = ${owner.id} and old.slug = ${eventSlug} and old.language = ${language}
    `;
    if (merged && merged.target_slug !== eventSlug) return null; // mergedEventRedirect() moves it
    const [shared] = await db<EventTypeRow[]>`
      select ${db(EVENT_COLUMNS.map((c) => `e.${c}`) as unknown as string[])}
      from app.event_types e
      join app.event_type_assignments a on a.event_type_id = e.id and a.user_id = ${owner.id} and a.is_active
      where e.owner_user_id is null and e.team_id is null and e.slug = ${eventSlug} and e.language = ${language} and e.is_active
        ${merged ? db`and e.id = ${merged.target_id}` : db``}
    `;
    if (!shared) return null;
    return {
      owner,
      resolved: await resolveRow(db, shared),
      fixedHost: { id: owner.id, slug: owner.slug, name: owner.name, photoUrl: owner.photoUrl, timezone: owner.timezone },
    };
  }
  const [row] = await db<EventTypeRow[]>`
    select ${db(EVENT_COLUMNS as unknown as string[])} from app.event_types
    where team_id = ${owner.id} and slug = ${eventSlug} and language = ${language} and is_active
  `;
  if (!row) return null;
  if (ref.kind === "team" && ref.memberSlug) {
    if (row.scheduling_mode !== "round_robin") return null;
    const member = await bookableMember(db, row, ref.memberSlug);
    if (!member) return null;
    return { owner, resolved: await resolveRow(db, row), fixedHost: member };
  }
  return { owner, resolved: await resolveRow(db, row) };
}

/**
 * The member a team page can be booked with: an active user with that slug who is an active
 * member of the page's team and, when the page lists hosts, one of them.
 */
async function bookableMember(db: Db, row: EventTypeRow, memberSlug: string): Promise<FixedHost | null> {
  const [u] = await db<UserRow[]>`
    select u.id, u.slug, u.name, u.photo_url, u.timezone
    from app.users u
    join app.team_members tm on tm.user_id = u.id and tm.team_id = ${row.team_id} and tm.status = 'active'
    where u.slug = ${memberSlug} and u.is_active
      and (
        not exists (select 1 from app.event_type_hosts h where h.event_type_id = ${row.id})
        or exists (select 1 from app.event_type_hosts h where h.event_type_id = ${row.id} and h.team_member_id = tm.id)
      )
  `;
  return u ? fixedHostOf(u) : null;
}

/**
 * Where an old personal address points after its page was merged into a shared meeting type:
 * the person's address of the shared type, when the person is still assigned to it and the
 * slug changed (an unchanged slug resolves directly). Null otherwise.
 */
export async function mergedEventRedirect(db: Db, userSlug: string, eventSlug: string, language: string): Promise<string | null> {
  if (!isLocale(language)) return null;
  const [row] = await db<{ slug: string; language: string }[]>`
    select t.slug, t.language
    from app.users u
    join app.event_types old on old.owner_user_id = u.id and old.slug = ${eventSlug} and old.language = ${language}
    join app.event_types t on t.id = old.merged_into_event_type_id
    join app.event_type_assignments a on a.event_type_id = t.id and a.user_id = u.id
    where u.slug = ${userSlug} and u.is_active
  `;
  if (!row || row.slug === eventSlug) return null;
  return eventPath("user", userSlug, row.slug, row.language);
}

/**
 * Loads an event type by id, for manage flows. Inactive types load too (callers decide).
 * A shared meeting type needs `hostUserId` (the person it is booked with) and is null without
 * one; `active` then also requires that person's assignment to be on.
 *
 * `teamArchived` is set for a page of an archived team. Its public pages are not found, so new
 * bookings check bookable(); existing bookings (reschedule, reminders) use `active` only.
 */
export async function loadEventTypeById(
  db: Db,
  id: string,
  opts: { hostUserId?: string | null } = {},
): Promise<(LoadedEventType & { active: boolean; teamArchived?: boolean }) | null> {
  const row = await eventRowById(db, id);
  if (!row) return null;
  if (isSharedRow(row)) {
    if (!opts.hostUserId) return null;
    const [u] = await db<(UserRow & { assigned: boolean | null })[]>`
      select u.id, u.slug, u.name, u.photo_url, u.timezone, a.is_active as assigned
      from app.users u
      left join app.event_type_assignments a on a.event_type_id = ${row.id} and a.user_id = u.id
      where u.id = ${opts.hostUserId}
    `;
    if (!u) return null;
    return {
      owner: userOwner(u),
      resolved: await resolveRow(db, row),
      fixedHost: fixedHostOf(u),
      active: row.is_active && u.assigned === true,
    };
  }
  let owner: Owner | null;
  let teamArchived = false;
  if (row.owner_user_id) {
    const [u] = await db<UserRow[]>`
      select id, slug, name, photo_url, timezone from app.users where id = ${row.owner_user_id}
    `;
    owner = u ? userOwner(u) : null;
  } else {
    const [t] = await db<{ id: string; slug: string; name: string; description: string | null; archived: boolean }[]>`
      select id, slug, name, description, archived_at is not null as archived from app.teams where id = ${row.team_id}
    `;
    owner = t ? { kind: "team", id: t.id, slug: t.slug, name: t.name, description: t.description } : null;
    teamArchived = t?.archived ?? false;
  }
  if (!owner) return null;
  return { owner, resolved: await resolveRow(db, row), active: row.is_active, ...(teamArchived ? { teamArchived } : {}) };
}

/** Whether a page loaded by id takes new bookings: it is active and its team is not archived. */
export function bookable(loaded: { active: boolean; teamArchived?: boolean }): boolean {
  return loaded.active && !loaded.teamArchived;
}

/**
 * The event type of an existing booking. A shared meeting type is loaded for the booking's
 * primary host. With `followMerge`, a personal page that was merged into a shared meeting type
 * loads that shared type for the page's owner instead (reschedule and "book again" use the
 * page as it is now; reminders and side effects keep the booking's own row).
 */
export async function loadEventTypeForBooking(
  db: Db,
  booking: { id: string; event_type_id: string },
  opts: { followMerge?: boolean } = {},
): Promise<(LoadedEventType & { active: boolean }) | null> {
  const [row] = await db<{ id: string; owner_user_id: string | null; team_id: string | null; merged_into_event_type_id: string | null }[]>`
    select id, owner_user_id, team_id, merged_into_event_type_id from app.event_types where id = ${booking.event_type_id}
  `;
  if (!row) return null;
  if (opts.followMerge && row.merged_into_event_type_id) {
    return loadEventTypeById(db, row.merged_into_event_type_id, { hostUserId: row.owner_user_id });
  }
  if (!isSharedRow(row)) return loadEventTypeById(db, row.id);
  return loadEventTypeById(db, row.id, { hostUserId: await primaryHostOf(db, booking.id) });
}

/**
 * The person a booking of a shared meeting type was booked with: its primary host, preferring
 * a host the engine chose over one set by a manual host change, then the current one.
 */
export async function primaryHostOf(db: Db, bookingId: string): Promise<string | null> {
  const [h] = await db<{ user_id: string }[]>`
    select user_id from app.booking_hosts
    where booking_id = ${bookingId} and role = 'primary'
    order by (assignment is null) desc, active desc, assigned_at desc nulls last, user_id
    limit 1
  `;
  return h?.user_id ?? null;
}

/**
 * Public path of an event type: /{person}/{type} and /{team}/{type}, or /{team}/{person}/{type}
 * for a team page booked with one member. Spanish and other variants add /{language}.
 */
export function eventPath(_ownerKind: "user" | "team", ownerSlug: string, eventSlug: string, language: string, memberSlug?: string | null): string {
  const base = memberSlug ? `/${ownerSlug}/${memberSlug}/${eventSlug}` : `/${ownerSlug}/${eventSlug}`;
  return language === "en" ? base : `${base}/${language}`;
}

/** The public path of a loaded event type in another variant (slug and language). */
export function loadedPath(loaded: LoadedEventType, eventSlug: string, language: string): string {
  return eventPath(loaded.owner.kind, loaded.owner.slug, eventSlug, language, pinnedMemberId(loaded) ? loaded.fixedHost!.slug : null);
}

/** Active counterpart variants (parent and children) in other languages. */
export async function loadAlternates(db: Db, loaded: LoadedEventType): Promise<{ language: Locale; path: string }[]> {
  const row = loaded.resolved.eventType;
  const familyRoot = row.parent_event_type_id ?? row.id;
  // A shared type's variant is offered only when the same person's assignment to it is on.
  const host = isSharedRow(row) ? (loaded.fixedHost?.id ?? null) : null;
  const rows = await db<{ language: string; slug: string }[]>`
    select e.language, e.slug from app.event_types e
    where e.is_active and e.id <> ${row.id}
      and (e.id = ${familyRoot} or e.parent_event_type_id = ${familyRoot})
      ${host ? db`and exists (select 1 from app.event_type_assignments a where a.event_type_id = e.id and a.user_id = ${host} and a.is_active)` : db``}
    order by e.language
  `;
  const seen = new Set<string>([row.language]);
  const out: { language: Locale; path: string }[] = [];
  for (const r of rows) {
    if (!isLocale(r.language) || seen.has(r.language) || r.slug !== row.slug) continue;
    seen.add(r.language);
    out.push({ language: r.language, path: loadedPath(loaded, r.slug, r.language) });
  }
  return out;
}

export function publicQuestions(questions: EventTypeQuestionRow[], language: string): PublicQuestion[] {
  return [...questions]
    .sort((a, b) => a.position - b.position)
    .map((q) => ({
      key: q.key,
      type: q.type,
      label: pickLocalized(q.label, language),
      required: q.required,
      options:
        q.type === "dropdown"
          ? parseOptions(q.options).map((o) => ({ value: o.value, label: pickLocalized(o.label, language) || o.value }))
          : [],
    }));
}

/**
 * Whether the booking page asks for SMS consent: the event type row sends merchant reminders
 * by text (merchant_reminder_channels) and the SMS provider is ready. While the provider is
 * not ready, or its settings cannot be read, no text would go out, so consent is not asked.
 */
async function sendsMerchantSms(db: Db, eventTypeId: string): Promise<boolean> {
  const [row] = await db<{ sms: boolean }[]>`
    select 'sms' = any(merchant_reminder_channels) as sms from app.event_types where id = ${eventTypeId}
  `;
  return !!row?.sms && (await smsChannelsAvailable());
}

export async function toPublicEventType(db: Db, loaded: LoadedEventType): Promise<PublicEventType> {
  const et = loaded.resolved.eventType;
  const language = (isLocale(et.language) ? et.language : "en") as Locale;
  const owner = loaded.owner;
  const member = pinnedMemberId(loaded) ? loaded.fixedHost! : null;
  return {
    ownerKind: owner.kind,
    ownerSlug: owner.slug,
    eventSlug: et.slug,
    language,
    name: et.name,
    description: pickLocalized(et.description, language),
    durations: [...et.durations].sort((a, b) => a - b),
    defaultDuration: et.default_duration,
    locationType: et.location_type,
    locationDetail: et.location_type === "teams" ? null : et.location_detail,
    schedulingMode: et.scheduling_mode,
    questions: publicQuestions(loaded.resolved.questions, language),
    host: member ? { name: member.name, photoUrl: member.photoUrl } : owner.kind === "user" ? { name: owner.name, photoUrl: owner.photoUrl } : null,
    team: owner.kind === "team" ? { name: owner.name, description: owner.description } : null,
    alternates: await loadAlternates(db, loaded),
    path: loadedPath(loaded, et.slug, language),
    ref: member ? `team:${owner.slug}:${member.slug}` : `${owner.kind}:${owner.slug}`,
    smsReminders: await sendsMerchantSms(db, et.id),
  };
}

type ListingRow = {
  id: string; parent_event_type_id: string | null; slug: string; language: string; name: string;
  description: Record<string, string>; durations: number[]; location_type: PublicEventType["locationType"];
  parent_durations: number[] | null; parent_description: Record<string, string> | null;
  parent_location_type: PublicEventType["locationType"] | null; overrides: string[];
};

/** One card per family (parent and variants), in the requested language when that variant is listed. */
function listingCards(rows: ListingRow[], language: Locale, path: (slug: string, language: string) => string): PublicEventCard[] {
  const families = new Map<string, ListingRow[]>();
  for (const r of rows) {
    if (!isLocale(r.language)) continue;
    const key = r.parent_event_type_id ?? r.id;
    families.set(key, [...(families.get(key) ?? []), r]);
  }
  const events: PublicEventCard[] = [];
  for (const members of families.values()) {
    const pick =
      members.find((m) => m.language === language) ??
      members.find((m) => !m.parent_event_type_id) ??
      members[0];
    const inherits = (group: string, field: string) =>
      pick.parent_event_type_id && !pick.overrides.includes(group) && !pick.overrides.includes(field);
    const description = inherits("branding", "description") ? pick.parent_description ?? {} : pick.description;
    const durations = inherits("durations", "durations") ? pick.parent_durations ?? pick.durations : pick.durations;
    const locationType = inherits("location", "location_type")
      ? pick.parent_location_type ?? pick.location_type
      : pick.location_type;
    events.push({
      name: pick.name,
      description: pickLocalized(description, pick.language),
      durations: [...durations].sort((a, b) => a - b),
      locationType,
      language: pick.language as Locale,
      path: path(pick.slug, pick.language),
    });
  }
  return events;
}

/**
 * Listed, active event types for a user or team page. A person's page lists their personal
 * pages and the shared meeting types assigned to them (assignment on); team types are not
 * listed there (/{team}/{person} books those). Each family (parent and variants) appears once,
 * in the requested language when that variant exists and is active. Null when the owner is
 * unknown or inactive or lists nothing, so an empty page gets the shared 404.
 */
export async function listPublicEventTypes(
  db: Db,
  ref: OwnerRef,
  language: Locale,
): Promise<{ owner: Owner; events: PublicEventCard[]; languages: Locale[] } | null> {
  const owner = await findOwner(db, ref);
  if (!owner) return null;
  const mine =
    owner.kind === "user"
      ? db`(e.owner_user_id = ${owner.id} or (e.owner_user_id is null and e.team_id is null and exists (
          select 1 from app.event_type_assignments a where a.event_type_id = e.id and a.user_id = ${owner.id} and a.is_active
        )))`
      : db`e.team_id = ${owner.id}`;
  const rows = await db<ListingRow[]>`
    select e.id, e.parent_event_type_id, e.slug, e.language, e.name, e.description, e.durations,
           e.location_type, e.overrides, p.durations as parent_durations,
           p.description as parent_description, p.location_type as parent_location_type
    from app.event_types e
    left join app.event_types p on p.id = e.parent_event_type_id
    where ${mine} and e.is_active and e.is_listed
    order by e.name, e.language
  `;
  const events = listingCards(rows, language, (slug, lang) => eventPath(owner.kind, owner.slug, slug, lang));
  if (!events.length) return null;
  const languages = [...new Set(rows.map((r) => r.language).filter(isLocale))] as Locale[];
  return { owner, events, languages };
}

/**
 * Team types that can be booked with one member (/{team}/{person}): active round-robin pages of
 * the team (listed or not) whose host pool includes that active member. Collective pages need
 * every host and are never offered. Null when the team, the member or the pages are missing.
 */
export async function listTeamMemberEventTypes(
  db: Db,
  teamSlug: string,
  memberSlug: string,
  language: Locale,
): Promise<{ team: Owner & { kind: "team" }; member: FixedHost; events: PublicEventCard[]; languages: Locale[] } | null> {
  const team = await findOwner(db, { kind: "team", slug: teamSlug });
  if (!team || team.kind !== "team") return null;
  const [u] = await db<(UserRow & { member_id: string })[]>`
    select u.id, u.slug, u.name, u.photo_url, u.timezone, tm.id as member_id
    from app.users u
    join app.team_members tm on tm.user_id = u.id and tm.team_id = ${team.id} and tm.status = 'active'
    where u.slug = ${memberSlug} and u.is_active
  `;
  if (!u) return null;
  const rows = await db<ListingRow[]>`
    select e.id, e.parent_event_type_id, e.slug, e.language, e.name, e.description, e.durations,
           e.location_type, e.overrides, p.durations as parent_durations,
           p.description as parent_description, p.location_type as parent_location_type
    from app.event_types e
    left join app.event_types p on p.id = e.parent_event_type_id
    where e.team_id = ${team.id} and e.is_active and e.scheduling_mode = 'round_robin'
      and (
        not exists (select 1 from app.event_type_hosts h where h.event_type_id = e.id)
        or exists (select 1 from app.event_type_hosts h where h.event_type_id = e.id and h.team_member_id = ${u.member_id})
      )
    order by e.name, e.language
  `;
  const events = listingCards(rows, language, (slug, lang) => eventPath("team", team.slug, slug, lang, u.slug));
  if (!events.length) return null;
  const languages = [...new Set(rows.map((r) => r.language).filter(isLocale))] as Locale[];
  return { team, member: fixedHostOf(u), events, languages };
}

// ---------------------------------------------------------------------------
// Engine inputs
// ---------------------------------------------------------------------------

type PoolRow = {
  user_id: string;
  team_member_id: string | null;
  name: string;
  photo_url: string | null;
  timezone: string;
  calendar_status: string | null;
  /** app.calendar_connected: delegated connection healthy, or the Outlook organization connection. */
  calendar_ok: boolean;
  weight: number;
  priority_tier: number;
  member_daily_cap: number | null;
  rr_assignment_count: number;
  rr_last_assigned_at: Date | null;
  unavailable_show_as: string[] | null;
  daily_booking_cap: number | null;
};

function minCap(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

/**
 * The host pool for an event type: the owner for individual events, otherwise active
 * team members (optionally restricted to event_type_hosts). Ordered for stable output.
 * Pass lockMembers inside the booking transaction to take FOR UPDATE row locks.
 */
export async function loadPool(db: Db, loaded: LoadedEventType, opts: { lockMembers?: boolean } = {}): Promise<PoolHost[]> {
  const et = loaded.resolved.eventType;
  const individual = individualHostId(loaded);
  const pinned = pinnedMemberId(loaded);
  const orgOn = await outlookOrgConnectionOn();
  let rows: PoolRow[];
  if (individual) {
    rows = await db<PoolRow[]>`
      select u.id as user_id, null::uuid as team_member_id, u.name, u.photo_url, u.timezone,
             cc.status::text as calendar_status, app.calendar_connected(u.id, ${orgOn}) as calendar_ok, 1 as weight, 1 as priority_tier, null::int as member_daily_cap,
             0::bigint as rr_assignment_count, null::timestamptz as rr_last_assigned_at,
             us.unavailable_show_as, us.daily_booking_cap
      from app.users u
      left join app.calendar_connections cc on cc.user_id = u.id
      left join app.user_settings us on us.user_id = u.id
      where u.id = ${individual} and u.is_active
    `;
  } else if (!et.team_id) {
    // A shared meeting type loaded without a person has no host.
    rows = [];
  } else {
    const subset = loaded.resolved.hosts;
    const ids = subset.map((h) => h.team_member_id);
    if (opts.lockMembers) {
      await db`
        select tm.id from app.team_members tm
        where tm.team_id = ${et.team_id} and tm.status = 'active' and tm.user_id is not null
          ${ids.length ? db`and tm.id = any(${ids}::uuid[])` : db``}
          ${pinned ? db`and tm.user_id = ${pinned}` : db``}
        order by tm.id
        for update
      `;
    }
    rows = await db<PoolRow[]>`
      select u.id as user_id, tm.id as team_member_id, u.name, u.photo_url, u.timezone,
             cc.status::text as calendar_status, app.calendar_connected(u.id, ${orgOn}) as calendar_ok, tm.weight, tm.priority_tier, tm.daily_cap as member_daily_cap,
             tm.rr_assignment_count, tm.rr_last_assigned_at, us.unavailable_show_as, us.daily_booking_cap
      from app.team_members tm
      join app.users u on u.id = tm.user_id
      left join app.calendar_connections cc on cc.user_id = u.id
      left join app.user_settings us on us.user_id = u.id
      where tm.team_id = ${et.team_id} and tm.status = 'active' and u.is_active
        ${ids.length ? db`and tm.id = any(${ids}::uuid[])` : db``}
        ${pinned ? db`and u.id = ${pinned}` : db``}
      order by tm.created_at, tm.id
    `;
  }
  const overrides = new Map(loaded.resolved.hosts.map((h) => [h.team_member_id, h]));
  return rows.map((r) => {
    const o = r.team_member_id ? overrides.get(r.team_member_id) : undefined;
    return {
      userId: r.user_id,
      teamMemberId: r.team_member_id,
      name: r.name,
      photoUrl: r.photo_url,
      timezone: r.timezone,
      eligible: r.calendar_ok,
      isRequired: o ? o.is_required : true,
      weight: o?.weight_override ?? r.weight,
      priorityTier: o?.priority_tier_override ?? r.priority_tier,
      rrAssignmentCount: Number(r.rr_assignment_count),
      rrLastAssignedAt: r.rr_last_assigned_at ? r.rr_last_assigned_at.getTime() : null,
      dailyCap: minCap(r.member_daily_cap, r.daily_booking_cap),
      unavailableShowAs: r.unavailable_show_as ?? DEFAULT_SHOW_AS,
    };
  });
}

/**
 * One user as a pool host (spec 2.2 and 2.8): the individual branch of loadPool, keyed by user
 * id. On a team page (`teamId`), the user's active team_members row supplies teamMemberId,
 * weight, tier, round-robin state and the member's daily cap; a user without one is still
 * loaded (an admin may assign anyone), with teamMemberId null. isRequired is true. Null when
 * the user is unknown or inactive. The host swap check and pinned hosts on reschedule use it.
 */
export async function loadPoolHost(db: Db, userId: string, teamId: string | null): Promise<PoolHost | null> {
  const orgOn = await outlookOrgConnectionOn();
  const [r] = await db<PoolRow[]>`
    select u.id as user_id, tm.id as team_member_id, u.name, u.photo_url, u.timezone,
           cc.status::text as calendar_status, app.calendar_connected(u.id, ${orgOn}) as calendar_ok, coalesce(tm.weight, 1) as weight, coalesce(tm.priority_tier, 1) as priority_tier,
           tm.daily_cap as member_daily_cap, coalesce(tm.rr_assignment_count, 0)::bigint as rr_assignment_count,
           tm.rr_last_assigned_at, us.unavailable_show_as, us.daily_booking_cap
    from app.users u
    left join app.team_members tm on tm.team_id = ${teamId}::uuid and tm.user_id = u.id and tm.status = 'active'
    left join app.calendar_connections cc on cc.user_id = u.id
    left join app.user_settings us on us.user_id = u.id
    where u.id = ${userId} and u.is_active
    limit 1
  `;
  if (!r) return null;
  return {
    userId: r.user_id,
    teamMemberId: r.team_member_id,
    name: r.name,
    photoUrl: r.photo_url,
    timezone: r.timezone,
    eligible: r.calendar_ok,
    isRequired: true,
    weight: r.weight,
    priorityTier: r.priority_tier,
    rrAssignmentCount: Number(r.rr_assignment_count),
    rrLastAssignedAt: r.rr_last_assigned_at ? r.rr_last_assigned_at.getTime() : null,
    dailyCap: minCap(r.member_daily_cap, r.daily_booking_cap),
    unavailableShowAs: r.unavailable_show_as ?? DEFAULT_SHOW_AS,
  };
}

function normalizeWeekly(raw: unknown): WeeklyRules {
  const src = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return Object.fromEntries(
    WEEKDAYS.map((d) => {
      const list = Array.isArray(src[d]) ? (src[d] as Interval[]) : [];
      return [d, list.filter((i) => i && typeof i.start === "string" && typeof i.end === "string")];
    }),
  ) as WeeklyRules;
}

async function loadSchedules(db: Db, ids: string[], from: number, to: number): Promise<Map<string, Schedule>> {
  const out = new Map<string, Schedule>();
  if (!ids.length) return out;
  const fromDate = DateTime.fromMillis(from - 2 * DAY_MS, { zone: "UTC" }).toISODate();
  const toDate = DateTime.fromMillis(to + 2 * DAY_MS, { zone: "UTC" }).toISODate();
  const [rows, overrides] = await Promise.all([
    db<{ id: string; timezone: string; weekly_rules: unknown }[]>`
      select id, timezone, weekly_rules from app.availability_schedules where id = any(${ids}::uuid[])
    `,
    db<{ schedule_id: string; date: string; intervals: Interval[] }[]>`
      select schedule_id, date::text as date, intervals from app.availability_overrides
      where schedule_id = any(${ids}::uuid[]) and date between ${fromDate}::date and ${toDate}::date
    `,
  ]);
  for (const r of rows) {
    const o: DateOverride[] = overrides
      .filter((x) => x.schedule_id === r.id)
      .map((x) => ({ date: x.date, intervals: Array.isArray(x.intervals) ? x.intervals : [] }));
    out.set(r.id, { timezone: r.timezone, weekly: normalizeWeekly(r.weekly_rules), overrides: o });
  }
  return out;
}

export type AvailabilityContext = {
  pool: PoolHost[];
  hosts: HostAvailabilityInput[];
  /** Null for a team event type without a schedule: the hosts' own schedules decide. */
  schedule: Schedule | null;
  eventBookingsPerDay: Record<string, Record<string, number>>;
};

/**
 * Builds engine inputs for [from, to). Busy data is loaded with a two-day margin so that
 * buffers and per-day caps at the edges are evaluated correctly.
 *
 * `hostSchedules`: every host gets their own default schedule (or the BTC default template),
 * also on individual pages, and the page keeps a schedule only when it has one of its own (no
 * fallback to the owner's). Used for hosts chosen by a person rather than by the page's pool:
 * the host swap check and pinned hosts on reschedule (spec 2.2 and 2.8).
 */
export async function loadAvailability(
  db: Db,
  loaded: LoadedEventType,
  pool: PoolHost[],
  range: { from: number; to: number },
  opts: { liveBusy?: Record<string, LiveBusyBlock[]> | null; excludeBookingId?: string | null; hostSchedules?: boolean } = {},
): Promise<AvailabilityContext> {
  const et = loaded.resolved.eventType;
  const userIds = pool.map((p) => p.userId);
  const marginFrom = new Date(range.from - 2 * DAY_MS);
  const marginTo = new Date(range.to + 2 * DAY_MS);

  const defaultScheduleRows = userIds.length
    ? await db<{ id: string; owner_user_id: string }[]>`
        select id, owner_user_id from app.availability_schedules
        where owner_user_id = any(${userIds}::uuid[]) and is_default
      `
    : [];
  const defaultByUser = new Map(defaultScheduleRows.map((r) => [r.owner_user_id, r.id]));
  const scheduleIds = [...new Set([...(et.schedule_id ? [et.schedule_id] : []), ...defaultByUser.values()])];

  const [schedules, busyRows, bookedRows, timeOff] = await Promise.all([
    loadSchedules(db, scheduleIds, range.from, range.to),
    userIds.length
      ? db<{ user_id: string; start_at: Date; end_at: Date; show_as: string; is_all_day: boolean }[]>`
          select user_id, start_at, end_at, show_as, is_all_day from app.busy_blocks
          where user_id = any(${userIds}::uuid[]) and booking_id is null
            and start_at < ${marginTo} and end_at > ${marginFrom}
        `
      : Promise.resolve([]),
    userIds.length
      ? db<{ user_id: string; lo: Date; hi: Date; start_at: Date; event_type_id: string; booking_id: string }[]>`
          select bh.user_id, lower(bh.blocked_range) as lo, upper(bh.blocked_range) as hi,
                 b.start_at, b.event_type_id, b.id as booking_id
          from app.booking_hosts bh join app.bookings b on b.id = bh.booking_id
          where bh.active and bh.user_id = any(${userIds}::uuid[])
            and bh.blocked_range && tstzrange(${marginFrom}, ${marginTo})
        `
      : Promise.resolve([]),
    loadTimeOffRanges(db, userIds, marginFrom, marginTo),
  ]);

  const individual = individualHostId(loaded);
  let schedule: Schedule | null;
  if (et.schedule_id && schedules.has(et.schedule_id)) schedule = schedules.get(et.schedule_id)!;
  else if (individual && !opts.hostSchedules) {
    const own = defaultByUser.get(individual);
    schedule = (own && schedules.get(own)) || DEFAULT_TEMPLATE;
  } else schedule = null;

  const eventBookingsPerDay: Record<string, Record<string, number>> = {};
  const hosts: HostAvailabilityInput[] = pool.map((p) => {
    const busy: BusyBlock[] = busyRows
      .filter((b) => b.user_id === p.userId)
      .map((b) => ({ start: b.start_at.getTime(), end: b.end_at.getTime(), showAs: b.show_as, isAllDay: b.is_all_day }));
    for (const live of opts.liveBusy?.[p.userId] ?? []) {
      busy.push({ start: live.start.getTime(), end: live.end.getTime(), showAs: live.showAs, isAllDay: !!live.isAllDay });
    }
    const booked: Range[] = [];
    const perDay: Record<string, number> = {};
    const eventPerDay: Record<string, number> = {};
    for (const b of bookedRows) {
      if (b.user_id !== p.userId || b.booking_id === opts.excludeBookingId) continue;
      booked.push({ start: b.lo.getTime(), end: b.hi.getTime() });
      const day = DateTime.fromJSDate(b.start_at, { zone: p.timezone }).toISODate()!;
      perDay[day] = (perDay[day] ?? 0) + 1;
      if (b.event_type_id === et.id) eventPerDay[day] = (eventPerDay[day] ?? 0) + 1;
    }
    eventBookingsPerDay[p.userId] = eventPerDay;
    let hostSchedule: Schedule | null = null;
    if (!individual || opts.hostSchedules) {
      const own = defaultByUser.get(p.userId);
      hostSchedule = (own && schedules.get(own)) || DEFAULT_TEMPLATE;
    }
    return {
      userId: p.userId,
      teamMemberId: p.teamMemberId ?? undefined,
      unavailableShowAs: p.unavailableShowAs,
      busy,
      booked,
      timeOff: timeOff.get(p.userId) ?? [],
      bookingsPerDay: perDay,
      dailyCap: p.dailyCap,
      timezone: p.timezone,
      schedule: hostSchedule,
      weight: p.weight,
      priorityTier: p.priorityTier,
      rrAssignmentCount: p.rrAssignmentCount,
      rrLastAssignedAt: p.rrLastAssignedAt,
      isRequired: p.isRequired,
      eligible: p.eligible,
    };
  });

  return { pool, hosts, schedule, eventBookingsPerDay };
}

export function slotSettings(et: EventTypeRow, durationMin: number, schedule: Schedule | null): SlotSettings {
  return {
    durationMin,
    slotIntervalMin: defaultSlotInterval(durationMin, et.slot_interval_min),
    bufferBeforeMin: et.buffer_before_min,
    bufferAfterMin: et.buffer_after_min,
    minNoticeMin: et.min_notice_min,
    bookingWindowDays: et.booking_window_days,
    maxPerDay: et.max_per_day,
    schedule,
  };
}
