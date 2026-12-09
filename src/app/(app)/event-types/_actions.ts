"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireUser, type SessionUser } from "@/server/auth/session";
import { withSessionUser, type Tx } from "@/server/db/client";
import { changedFields, writeAudit, writeAuditDiff } from "@/server/audit";
import type { ActionState } from "@/lib/form-state";
import { bool, fail, invalid, isUuid, json, ok, pgCode, pgConstraint, requestIpHash, str } from "@/server/ui/form";
import { HEX_COLOR_RE, hostSchema, PAGES_ADMIN_ONLY, questionsSchema, REMINDER_CHOICES, SLUG_RE, VARIANT_GROUPS, type VariantGroupKey } from "@/lib/event-types";
import { can } from "@/lib/permissions";
import { isReservedSlug } from "@/server/auth/slug";
import { AGENT_REMINDER_CHANNELS, AGENT_REMINDER_CHOICES, DEFAULT_AGENT_CHANNELS, DEFAULT_MERCHANT_CHANNELS, MERCHANT_REMINDER_CHANNELS, SMS_CHANNEL, SMS_UNAVAILABLE_MESSAGE, turnsOnSms } from "@/lib/reminders";
import { smsChannelsAvailable } from "@/server/sms/readiness";
import { ArchiveError, setEventTypeArchived } from "@/server/archive";
import { auditSnapshot, canWrite, loadBundle } from "./_data";

/**
 * Only admins create, edit, turn on or off and delete booking pages, personal and team pages
 * alike. While an admin is signed in as someone else, that person's role applies.
 */
function managesPages(user: SessionUser): boolean {
  return can(user.role, "pages.manage_all");
}

const optionalInt = (min: number, max: number) =>
  z.union([z.literal(""), z.coerce.number().int("Use a whole number.").min(min, `Must be at least ${min}.`).max(max, `Must be at most ${max}.`)]).transform((v) => (v === "" ? null : v));

const requiredInt = (min: number, max: number) => z.coerce.number().int("Use a whole number.").min(min, `Must be at least ${min}.`).max(max, `Must be at most ${max}.`);

const formSchema = z
  .object({
    name: z.string().trim().min(1, "Enter a name.").max(120, "Keep the name under 120 characters."),
    slug: z
      .string()
      .trim()
      .toLowerCase()
      .regex(SLUG_RE, "Use lowercase letters, numbers and hyphens (not at the start or end).")
      .refine((s) => !isReservedSlug(s), "This slug is reserved."),
    descriptionEn: z.string().trim().max(2000, "Keep the description under 2000 characters."),
    descriptionEs: z.string().trim().max(2000, "Keep the description under 2000 characters."),
    durations: z.array(z.coerce.number().int().min(5).max(480)).min(1, "Choose at least one duration.").max(10),
    defaultDuration: z.coerce.number().int(),
    locationType: z.enum(["teams", "phone", "in_person", "custom"]),
    locationDetail: z.string().trim().max(500, "Keep this under 500 characters."),
    scheduleId: z.union([z.literal(""), z.string().uuid()]).transform((v) => (v === "" ? null : v)),
    bufferBefore: requiredInt(0, 240),
    bufferAfter: requiredInt(0, 240),
    minNotice: requiredInt(0, 525600),
    maxPerDay: optionalInt(1, 100),
    bookingWindowDays: requiredInt(1, 365),
    slotInterval: optionalInt(5, 240),
    reminders: z.array(z.coerce.number().refine((n) => REMINDER_CHOICES.some((r) => r.value === n), "Unknown reminder.")).max(8),
    merchantReminderChannels: z
      .array(z.enum(MERCHANT_REMINDER_CHANNELS.map((c) => c.value) as ["email", "sms"], "Unknown channel."))
      .max(2)
      .transform((v) => [...new Set(v)]),
    agentReminderChannels: z
      .array(z.enum(AGENT_REMINDER_CHANNELS.map((c) => c.value) as ["email", "slack", "sms"], "Unknown channel."))
      .max(3)
      .transform((v) => [...new Set(v)]),
    agentReminders: z
      .array(z.coerce.number().refine((n) => AGENT_REMINDER_CHOICES.some((r) => r.value === n), "Unknown reminder."))
      .max(8)
      .transform((v) => [...new Set(v)].sort((a, b) => b - a)),
    isActive: z.boolean(),
    isListed: z.boolean(),
    brandAccent: z.union([z.literal(""), z.string().regex(HEX_COLOR_RE, "Use a hex color like #0D66A5.")]).transform((v) => (v === "" ? null : v)),
    questions: questionsSchema,
    schedulingMode: z.enum(["round_robin", "collective"]).optional(),
    rrStrategy: z.enum(["fairness", "weighted", "priority"]).optional(),
    rrSticky: z.boolean(),
    hosts: z.array(hostSchema).max(200),
  })
  .superRefine((v, ctx) => {
    if (v.agentReminderChannels.length && !v.agentReminders.length) {
      ctx.addIssue({ code: "custom", path: ["agentReminders"], message: "Choose when agents are reminded." });
    }
    if (!v.durations.includes(v.defaultDuration)) {
      ctx.addIssue({ code: "custom", path: ["defaultDuration"], message: "The default must be one of the selected durations." });
    }
    if ((v.locationType === "in_person" || v.locationType === "custom") && !v.locationDetail) {
      ctx.addIssue({ code: "custom", path: ["locationDetail"], message: v.locationType === "in_person" ? "Enter the address." : "Describe the location." });
    }
  });

type FormValues = z.output<typeof formSchema>;

/** Reminder columns of app.event_types, as loaded by loadBundle. */
type ReminderColumns = {
  reminder_offsets_min: number[];
  merchant_reminder_channels?: string[];
  agent_reminder_channels?: string[];
  agent_reminder_offsets_min?: number[];
};

function readForm(fd: FormData) {
  return formSchema.safeParse({
    name: str(fd, "name"),
    slug: str(fd, "slug"),
    descriptionEn: str(fd, "descriptionEn"),
    descriptionEs: str(fd, "descriptionEs"),
    durations: fd.getAll("durations").map(String),
    defaultDuration: str(fd, "defaultDuration"),
    locationType: str(fd, "locationType"),
    locationDetail: str(fd, "locationDetail"),
    scheduleId: str(fd, "scheduleId"),
    bufferBefore: str(fd, "bufferBefore") || "0",
    bufferAfter: str(fd, "bufferAfter") || "0",
    minNotice: str(fd, "minNotice") || "0",
    maxPerDay: str(fd, "maxPerDay"),
    bookingWindowDays: str(fd, "bookingWindowDays"),
    slotInterval: str(fd, "slotInterval"),
    reminders: fd.getAll("reminders").map(String),
    merchantReminderChannels: fd.getAll("merchantReminderChannels").map(String),
    agentReminderChannels: fd.getAll("agentReminderChannels").map(String),
    agentReminders: fd.getAll("agentReminders").map(String),
    isActive: bool(fd, "isActive"),
    isListed: bool(fd, "isListed"),
    brandAccent: str(fd, "brandAccent"),
    questions: json(fd, "questions") ?? [],
    schedulingMode: str(fd, "schedulingMode") || undefined,
    rrStrategy: str(fd, "rrStrategy") || undefined,
    rrSticky: bool(fd, "rrSticky"),
    hosts: json(fd, "hosts") ?? [],
  });
}

/** Whether the form asks for text message reminders on any channel. */
function wantsSms(v: FormValues): boolean {
  return v.merchantReminderChannels.includes(SMS_CHANNEL) || v.agentReminderChannels.includes(SMS_CHANNEL);
}

/**
 * Field errors for text message channels this save would turn on while the SMS provider is
 * not ready, or null. Channels already saved on the event type are kept, so other edits
 * still save and a channel can still be turned off.
 */
function smsChannelErrors(saved: { merchant: readonly string[]; agent: readonly string[] }, v: FormValues): Record<string, string> | null {
  const errors: Record<string, string> = {};
  if (turnsOnSms(saved.merchant, v.merchantReminderChannels)) errors.merchantReminderChannels = SMS_UNAVAILABLE_MESSAGE;
  if (turnsOnSms(saved.agent, v.agentReminderChannels)) errors.agentReminderChannels = SMS_UNAVAILABLE_MESSAGE;
  return Object.keys(errors).length ? errors : null;
}

class SmsUnavailableError extends Error {
  constructor(readonly fieldErrors: Record<string, string>) {
    super(SMS_UNAVAILABLE_MESSAGE);
  }
}

function slugConflict(err: unknown): boolean {
  const c = pgConstraint(err);
  return pgCode(err) === "23505" && (c === "event_types_user_slug_lang" || c === "event_types_team_slug_lang" || c === "event_types_shared_slug_lang");
}

async function saveQuestions(tx: Tx, eventTypeId: string, questions: FormValues["questions"]): Promise<void> {
  const keys = questions.map((q) => q.key);
  await tx`delete from app.event_type_questions where event_type_id = ${eventTypeId} and not (key = any(${keys}))`;
  for (const [i, q] of questions.entries()) {
    const label = { ...(q.label.en ? { en: q.label.en } : {}), ...(q.label.es ? { es: q.label.es } : {}) };
    const options = q.type === "dropdown" ? q.options.map((o) => ({ value: o.value, label: { ...(o.label.en ? { en: o.label.en } : {}), ...(o.label.es ? { es: o.label.es } : {}) } })) : [];
    await tx`
      insert into app.event_type_questions (event_type_id, key, type, label, options, required, position)
      values (${eventTypeId}, ${q.key}, ${q.type}, ${tx.json(label)}, ${tx.json(options)}, ${q.required}, ${i})
      on conflict (event_type_id, key) do update
        set type = excluded.type, label = excluded.label, options = excluded.options,
            required = excluded.required, position = excluded.position
    `;
  }
}

async function saveHosts(tx: Tx, eventTypeId: string, teamId: string, hosts: FormValues["hosts"]): Promise<string | null> {
  const ids = [...new Set(hosts.map((h) => h.teamMemberId))];
  if (ids.length) {
    const valid = await tx<{ id: string }[]>`select id from app.team_members where team_id = ${teamId} and id = any(${ids})`;
    if (valid.length !== ids.length) return "One of the selected hosts is not a member of this team.";
  }
  await tx`delete from app.event_type_hosts where event_type_id = ${eventTypeId}`;
  for (const h of hosts) {
    await tx`
      insert into app.event_type_hosts (event_type_id, team_member_id, is_required, weight_override, priority_tier_override)
      values (${eventTypeId}, ${h.teamMemberId}, ${h.isRequired}, ${h.weightOverride}, ${h.priorityTierOverride})
      on conflict do nothing
    `;
  }
  return null;
}

function description(v: FormValues): Record<string, string> {
  return { ...(v.descriptionEn ? { en: v.descriptionEn } : {}), ...(v.descriptionEs ? { es: v.descriptionEs } : {}) };
}

type OwnerChoice = { userId: string; teamId: null } | { userId: null; teamId: string } | { userId: null; teamId: null };

/**
 * The Owner field of the create form: "shared" for a shared meeting type (people are assigned
 * after creating it), "me", "user:<id>" for another user, or a team id. Returns null for
 * anything else.
 */
function readOwner(raw: string, me: string): OwnerChoice | null {
  if (raw === "shared") return { userId: null, teamId: null };
  if (!raw || raw === "me") return { userId: me, teamId: null };
  if (raw.startsWith("user:")) {
    const userId = raw.slice("user:".length);
    return isUuid(userId) ? { userId, teamId: null } : null;
  }
  return isUuid(raw) ? { userId: null, teamId: raw } : null;
}

const INVALID_OWNER = "Choose an active user or a team.";
const FOREIGN_SCHEDULE = "Choose one of the owner's schedules, or leave the owner's default schedule.";
const SHARED_SCHEDULE = "A meeting type uses each person's own default schedule. Leave the schedule empty.";

/**
 * Why the chosen owner cannot get this page, or null: the team must exist, another user must
 * be active, and a schedule chosen for another user must be theirs.
 */
async function ownerProblem(tx: Tx, owner: OwnerChoice, scheduleId: string | null, me: string): Promise<{ field: string; message: string } | null> {
  if (!owner.userId && !owner.teamId) {
    return scheduleId ? { field: "scheduleId", message: SHARED_SCHEDULE } : null;
  }
  if (owner.teamId) {
    const [team] = await tx<{ id: string }[]>`select id from app.teams where id = ${owner.teamId}`;
    return team ? null : { field: "owner", message: INVALID_OWNER };
  }
  if (owner.userId === me) return null;
  const [active] = await tx<{ id: string }[]>`select id from app.users where id = ${owner.userId} and is_active`;
  if (!active) return { field: "owner", message: INVALID_OWNER };
  if (scheduleId) {
    const [own] = await tx<{ id: string }[]>`select id from app.availability_schedules where id = ${scheduleId} and owner_user_id = ${owner.userId}`;
    if (!own) return { field: "scheduleId", message: FOREIGN_SCHEDULE };
  }
  return null;
}

export async function createEventTypeAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireUser();
  if (!managesPages(user)) return fail(PAGES_ADMIN_ONLY);
  const owner = readOwner(str(fd, "owner"), user.id);
  const language = str(fd, "language") === "es" ? "es" : "en";
  const parsed = readForm(fd);
  if (!parsed.success) return invalid(parsed.error);
  const v = parsed.data;
  if (!owner) return fail(INVALID_OWNER, { owner: INVALID_OWNER });
  const teamId = owner.teamId;
  if (wantsSms(v) && !(await smsChannelsAvailable())) {
    // A new page starts from the default channels, so the default merchant texts can be saved.
    const smsErrors = smsChannelErrors({ merchant: DEFAULT_MERCHANT_CHANNELS, agent: DEFAULT_AGENT_CHANNELS }, v);
    if (smsErrors) return fail(SMS_UNAVAILABLE_MESSAGE, smsErrors);
  }

  let id: string;
  try {
    const result = await withSessionUser(user, async (tx) => {
      const problem = await ownerProblem(tx, owner, v.scheduleId, user.id);
      if (problem) return problem;
      // No RETURNING: the SELECT policy's security-definer check cannot see a row inserted
      // by the same statement, so the id is generated here instead.
      const row = { id: randomUUID() };
      await tx`
        insert into app.event_types (
          id, owner_user_id, team_id, slug, language, name, description, durations, default_duration,
          location_type, location_detail, schedule_id, buffer_before_min, buffer_after_min, min_notice_min,
          max_per_day, booking_window_days, slot_interval_min, scheduling_mode, rr_strategy,
          rr_sticky_returning_invitee, reminder_offsets_min, is_active, is_listed, brand_accent,
          merchant_reminder_channels, agent_reminder_channels, agent_reminder_offsets_min
        ) values (
          ${row.id}, ${owner.userId}, ${teamId}, ${v.slug}, ${language}, ${v.name}, ${tx.json(description(v))},
          ${v.durations}, ${v.defaultDuration}, ${v.locationType}, ${v.locationDetail || null}, ${v.scheduleId},
          ${v.bufferBefore}, ${v.bufferAfter}, ${v.minNotice}, ${v.maxPerDay}, ${v.bookingWindowDays}, ${v.slotInterval},
          ${teamId ? (v.schedulingMode ?? "round_robin") : "individual"}, ${v.rrStrategy ?? "fairness"},
          ${teamId ? v.rrSticky : false}, ${v.reminders}, ${v.isActive}, ${v.isListed}, ${v.brandAccent},
          ${v.merchantReminderChannels}, ${v.agentReminderChannels}, ${v.agentReminders}
        )
      `;
      await saveQuestions(tx, row.id, v.questions);
      if (teamId) {
        const err = await saveHosts(tx, row.id, teamId, v.hosts);
        if (err) throw new HostError(err);
      }
      await writeAudit(tx, {
        actorUserId: user.id,
        action: "event_type.create",
        entityType: "event_type",
        entityId: row.id,
        after: { name: v.name, slug: v.slug, teamId, ownerUserId: owner.userId },
      });
      return { id: row.id };
    });
    if ("field" in result) return fail(result.message, { [result.field]: result.message });
    id = result.id;
  } catch (err) {
    if (err instanceof HostError) return fail(err.message, { hosts: err.message });
    if (slugConflict(err)) {
      const where = owner.userId || owner.teamId ? "The owner already has" : "There is already";
      const kind = owner.userId || owner.teamId ? "booking page" : "meeting type";
      return fail("That slug is already used.", { slug: `${where} a ${language === "es" ? "Spanish" : "English"} ${kind} with this slug.` });
    }
    throw err;
  }
  revalidatePath("/event-types");
  redirect(`/event-types/${id}?created=1`);
}

class HostError extends Error {}

class FieldError extends Error {
  constructor(
    message: string,
    readonly fieldErrors: Record<string, string>,
  ) {
    super(message);
  }
}

export async function updateEventTypeAction(id: string, _prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireUser();
  if (!managesPages(user)) return fail(PAGES_ADMIN_ONLY);
  if (!isUuid(id)) return fail("Booking page not found.");
  const parsed = readForm(fd);
  if (!parsed.success) return invalid(parsed.error);
  const v = parsed.data;
  const ipHash = await requestIpHash();
  const smsReady = wantsSms(v) ? await smsChannelsAvailable() : true;

  try {
    const res = await withSessionUser(user, async (tx) => {
      if (!(await canWrite(tx, id))) return "not_found" as const;
      const bundle = await loadBundle(tx, id);
      if (!bundle) return "not_found" as const;
      const before = (await auditSnapshot(tx, id))!;
      const et = bundle.eventType;
      const isChild = Boolean(et.parent_event_type_id);
      const own = (g: VariantGroupKey) => !isChild || et.overrides.includes(g);
      const rem = et as typeof et & ReminderColumns;
      if (!et.owner_user_id && !et.team_id && v.scheduleId && v.scheduleId !== et.schedule_id) {
        throw new FieldError(SHARED_SCHEDULE, { scheduleId: SHARED_SCHEDULE });
      }
      if (!smsReady) {
        const smsErrors = smsChannelErrors({ merchant: rem.merchant_reminder_channels ?? [], agent: rem.agent_reminder_channels ?? [] }, v);
        if (smsErrors) throw new SmsUnavailableError(smsErrors);
      }

      // Inherited groups on a variant are read-only here; they are edited on the parent.
      await tx`
        update app.event_types set
          name = ${v.name},
          slug = ${isChild ? et.slug : v.slug},
          description = ${own("branding") ? tx.json(description(v)) : tx.json(et.description)},
          brand_accent = ${own("branding") ? v.brandAccent : et.brand_accent},
          durations = ${own("durations") ? v.durations : et.durations},
          default_duration = ${own("durations") ? v.defaultDuration : et.default_duration},
          location_type = ${own("location") ? v.locationType : et.location_type},
          location_detail = ${own("location") ? v.locationDetail || null : et.location_detail},
          buffer_before_min = ${own("buffers") ? v.bufferBefore : et.buffer_before_min},
          buffer_after_min = ${own("buffers") ? v.bufferAfter : et.buffer_after_min},
          min_notice_min = ${own("buffers") ? v.minNotice : et.min_notice_min},
          schedule_id = ${v.scheduleId},
          max_per_day = ${v.maxPerDay},
          booking_window_days = ${v.bookingWindowDays},
          slot_interval_min = ${v.slotInterval},
          scheduling_mode = ${et.team_id ? (v.schedulingMode ?? et.scheduling_mode) : "individual"},
          rr_strategy = ${v.rrStrategy ?? et.rr_strategy},
          rr_sticky_returning_invitee = ${et.team_id ? v.rrSticky : false},
          reminder_offsets_min = ${v.reminders},
          merchant_reminder_channels = ${v.merchantReminderChannels},
          agent_reminder_channels = ${v.agentReminderChannels},
          agent_reminder_offsets_min = ${v.agentReminders},
          is_active = ${v.isActive},
          is_listed = ${v.isListed}
        where id = ${id}
      `;
      if (!isChild && v.slug !== et.slug) {
        await tx`update app.event_types set slug = ${v.slug} where parent_event_type_id = ${id}`;
      }
      if (own("questions")) await saveQuestions(tx, id, v.questions);
      if (et.team_id) {
        const err = await saveHosts(tx, id, et.team_id, v.hosts);
        if (err) throw new HostError(err);
      }
      // Only the settings that changed, including questions and hosts. Reminder settings have
      // their own entry below.
      await writeAuditDiff(tx, {
        actorUserId: user.id,
        action: "event_type.update",
        entityType: "event_type",
        entityId: id,
        before,
        after: (await auditSnapshot(tx, id))!,
        ipHash,
      });
      const reminderChanges = changedFields<ReminderColumns>(
        {
          reminder_offsets_min: et.reminder_offsets_min,
          merchant_reminder_channels: rem.merchant_reminder_channels,
          agent_reminder_channels: rem.agent_reminder_channels,
          agent_reminder_offsets_min: rem.agent_reminder_offsets_min,
        },
        {
          reminder_offsets_min: v.reminders,
          merchant_reminder_channels: v.merchantReminderChannels,
          agent_reminder_channels: v.agentReminderChannels,
          agent_reminder_offsets_min: v.agentReminders,
        },
      );
      if (reminderChanges) {
        await writeAudit(tx, {
          actorUserId: user.id,
          action: "event_type.update_reminders",
          entityType: "event_type",
          entityId: id,
          ...reminderChanges,
          ipHash,
        });
      }
      return "ok" as const;
    });
    if (res === "not_found") return fail("Booking page not found or you cannot edit it.");
  } catch (err) {
    if (err instanceof HostError) return fail(err.message, { hosts: err.message });
    if (err instanceof SmsUnavailableError || err instanceof FieldError) return fail(err.message, err.fieldErrors);
    if (slugConflict(err)) return fail("That slug is already used.", { slug: "Another booking page of the same owner (or another meeting type) uses this slug in the same language." });
    if (pgCode(err) === "23514" && pgConstraint(err) === "event_types_archived_check") {
      return fail("This booking page is archived. Restore it before turning it on.", { isActive: "Restore the page first." });
    }
    if (pgCode(err) === "23514" && pgConstraint(err) === "event_types_merged_check") {
      return fail("This page was merged into a meeting type and cannot be turned on. Turn the person on in the meeting type's People instead.");
    }
    if (pgCode(err) === "42501" && String((err as Error).message).includes("admin cutover")) {
      return fail("This page was imported from Calendly. An admin takes it live from Admin > Import.");
    }
    throw err;
  }
  revalidatePath(`/event-types/${id}`);
  revalidatePath("/event-types");
  return ok("Booking page saved.");
}

export async function deleteEventTypeAction(id: string): Promise<ActionState> {
  const user = await requireUser();
  if (!managesPages(user)) return fail(PAGES_ADMIN_ONLY);
  if (!isUuid(id)) return fail("Booking page not found.");
  try {
    const res = await withSessionUser(user, async (tx) => {
      if (!(await canWrite(tx, id))) return false;
      const [{ n }] = await tx<{ n: number }[]>`
        select count(*)::int as n from app.bookings
        where event_type_id = ${id} or event_type_id in (select id from app.event_types where parent_event_type_id = ${id})
      `;
      if (n > 0) throw new HostError("This booking page has bookings, so it cannot be deleted. Turn it off instead.");
      const [row] = await tx<{ name: string }[]>`delete from app.event_types where id = ${id} returning name`;
      if (!row) return false;
      await writeAudit(tx, { actorUserId: user.id, action: "event_type.delete", entityType: "event_type", entityId: id, before: { name: row.name } });
      return true;
    });
    if (!res) return fail("Booking page not found or you cannot delete it.");
  } catch (err) {
    if (err instanceof HostError) return fail(err.message);
    throw err;
  }
  revalidatePath("/event-types");
  redirect("/event-types?deleted=1");
}

/**
 * Archives a booking page with its language variants (turned off, hidden from the list), or
 * restores it. A restored page stays off until an admin turns it on. Admins only.
 */
async function setArchived(id: string, archive: boolean): Promise<ActionState> {
  const user = await requireUser();
  if (!managesPages(user)) return fail(PAGES_ADMIN_ONLY);
  if (!isUuid(id)) return fail("Booking page not found.");
  const ipHash = await requestIpHash();
  let res;
  try {
    res = await withSessionUser(user, async (tx) => {
      if (!(await canWrite(tx, id))) return null;
      return setEventTypeArchived(tx, id, archive, { actorUserId: user.id, ipHash });
    });
  } catch (err) {
    if (err instanceof ArchiveError) return fail(err.message);
    throw err;
  }
  if (!res) return fail("Booking page not found or you cannot change it.");
  revalidatePath(`/event-types/${id}`);
  revalidatePath("/event-types");
  if (!res.changed) return ok(archive ? `"${res.name}" is already archived.` : `"${res.name}" is not archived.`);
  return ok(archive ? `"${res.name}" archived. It is off and hidden from the list.` : `"${res.name}" restored. Turn on Accepting bookings when it is ready.`);
}

export async function archiveEventTypeAction(id: string): Promise<ActionState> {
  return setArchived(id, true);
}

export async function restoreEventTypeAction(id: string): Promise<ActionState> {
  return setArchived(id, false);
}

/** Creates the Spanish variant of an English event type: same slug, language "es", nothing overridden. */
export async function createSpanishVariantAction(parentId: string): Promise<ActionState> {
  const user = await requireUser();
  if (!managesPages(user)) return fail(PAGES_ADMIN_ONLY);
  if (!isUuid(parentId)) return fail("Booking page not found.");
  let childId: string | null = null;
  try {
    childId = await withSessionUser(user, async (tx) => {
      if (!(await canWrite(tx, parentId))) return null;
      const [p] = await tx<{ id: string; language: string; parent_event_type_id: string | null }[]>`
        select id, language, parent_event_type_id from app.event_types where id = ${parentId}
      `;
      if (!p || p.parent_event_type_id || p.language !== "en") return null;
      const row = { id: randomUUID() };
      await tx`
        insert into app.event_types (
          id, owner_user_id, team_id, slug, language, parent_event_type_id, overrides, name, description, durations,
          default_duration, location_type, location_detail, schedule_id, buffer_before_min, buffer_after_min,
          min_notice_min, max_per_day, booking_window_days, slot_interval_min, scheduling_mode, rr_strategy,
          rr_sticky_returning_invitee, reminder_offsets_min, is_active, is_listed, brand_accent,
          merchant_reminder_channels, agent_reminder_channels, agent_reminder_offsets_min, archived_at, archived_by
        )
        select ${row.id}, owner_user_id, team_id, slug, 'es', id, '{}', name, description, durations,
               default_duration, location_type, location_detail, schedule_id, buffer_before_min, buffer_after_min,
               min_notice_min, max_per_day, booking_window_days, slot_interval_min, scheduling_mode, rr_strategy,
               rr_sticky_returning_invitee, reminder_offsets_min, false, is_listed, brand_accent,
               merchant_reminder_channels, agent_reminder_channels, agent_reminder_offsets_min, archived_at, archived_by
        from app.event_types where id = ${parentId}
      `;
      await writeAudit(tx, { actorUserId: user.id, action: "event_type.create_variant", entityType: "event_type", entityId: row.id, after: { parentId, language: "es" } });
      return row.id;
    });
  } catch (err) {
    if (pgCode(err) === "23505") return fail("A Spanish variant already exists.");
    throw err;
  }
  if (!childId) return fail("Only English booking pages can get a Spanish variant.");
  revalidatePath(`/event-types/${parentId}`);
  revalidatePath("/event-types");
  redirect(`/event-types/${parentId}/variants?created=1`);
}

const toggleSchema = z.object({
  group: z.enum(VARIANT_GROUPS.map((g) => g.key) as [VariantGroupKey, ...VariantGroupKey[]]),
  override: z.boolean(),
});

/**
 * Turns inheritance off (override) or back on for one group of a variant. When a group
 * becomes overridden, the parent's current values are copied so the variant starts identical.
 */
export async function toggleOverrideAction(childId: string, _prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireUser();
  if (!managesPages(user)) return fail(PAGES_ADMIN_ONLY);
  const parsed = toggleSchema.safeParse({ group: str(fd, "group"), override: str(fd, "override") === "1" });
  if (!parsed.success || !isUuid(childId)) return fail("Invalid request.");
  const { group, override } = parsed.data;

  const res = await withSessionUser(user, async (tx) => {
    if (!(await canWrite(tx, childId))) return "not_found" as const;
    const [c] = await tx<{ parent_event_type_id: string | null; overrides: string[] }[]>`
      select parent_event_type_id, overrides from app.event_types where id = ${childId}
    `;
    if (!c?.parent_event_type_id) return "not_variant" as const;
    const parentId = c.parent_event_type_id;
    const next = override ? [...new Set([...c.overrides, group])] : c.overrides.filter((g) => g !== group);
    await tx`update app.event_types set overrides = ${next} where id = ${childId}`;

    if (override) {
      if (group === "durations") {
        await tx`update app.event_types c set durations = p.durations, default_duration = p.default_duration from app.event_types p where p.id = ${parentId} and c.id = ${childId}`;
      } else if (group === "location") {
        await tx`update app.event_types c set location_type = p.location_type, location_detail = p.location_detail from app.event_types p where p.id = ${parentId} and c.id = ${childId}`;
      } else if (group === "buffers") {
        await tx`update app.event_types c set buffer_before_min = p.buffer_before_min, buffer_after_min = p.buffer_after_min, min_notice_min = p.min_notice_min from app.event_types p where p.id = ${parentId} and c.id = ${childId}`;
      } else if (group === "branding") {
        await tx`update app.event_types c set brand_accent = p.brand_accent, description = p.description from app.event_types p where p.id = ${parentId} and c.id = ${childId}`;
      } else if (group === "questions") {
        await tx`delete from app.event_type_questions where event_type_id = ${childId}`;
        await tx`
          insert into app.event_type_questions (event_type_id, key, type, label, options, required, position)
          select ${childId}, key, type, label, options, required, position from app.event_type_questions where event_type_id = ${parentId}
        `;
      } else if (group === "sf_settings") {
        await tx`
          insert into app.event_type_sf_settings (event_type_id, create_sf_lead, field_mapping, static_values, campaign_id, owner_mode, owner_fixed_id,
                                                  create_task, create_note, set_meeting_booked_fields, lead_mode,
                                                  log_skipped_converted, partner_notify_lead_created, partner_duplicate_check,
                                                  partner_email_to, partner_email_bcc, partner_email_reply_to, updated_by)
          select ${childId}, create_sf_lead, field_mapping, static_values, campaign_id, owner_mode, owner_fixed_id,
                 create_task, create_note, set_meeting_booked_fields, lead_mode,
                 log_skipped_converted, partner_notify_lead_created, partner_duplicate_check,
                 partner_email_to, partner_email_bcc, partner_email_reply_to, ${user.id}
          from app.event_type_sf_settings where event_type_id = ${parentId}
          on conflict (event_type_id) do nothing
        `;
        await tx`
          insert into app.event_type_sf_settings (event_type_id, updated_by) values (${childId}, ${user.id})
          on conflict (event_type_id) do nothing
        `;
      }
    } else if (group === "sf_settings") {
      // The resolver treats a variant's own Salesforce row as an override, so remove it.
      await tx`delete from app.event_type_sf_settings where event_type_id = ${childId}`;
    }
    await writeAudit(tx, {
      actorUserId: user.id,
      action: override ? "event_type.override_group" : "event_type.inherit_group",
      entityType: "event_type",
      entityId: childId,
      before: { overrides: c.overrides },
      after: { overrides: next },
    });
    return parentId;
  });
  if (res === "not_found") return fail("Booking page not found or you cannot edit it.");
  if (res === "not_variant") return fail("This booking page is not a language variant.");
  revalidatePath(`/event-types/${res}/variants`);
  revalidatePath(`/event-types/${childId}`);
  if (group === "sf_settings") revalidatePath(`/admin/event-types/${childId}/salesforce`);
  const label = VARIANT_GROUPS.find((g) => g.key === group)?.label ?? group;
  return ok(override ? `${label} is now overridden on the variant.` : `${label} is inherited from the parent again.`);
}
