"use server";

import { revalidatePath } from "next/cache";
import { DateTime } from "luxon";
import { z } from "zod";
import { requireAdmin, type SessionUser } from "@/server/auth/session";
import { withSessionUser } from "@/server/db/client";
import {
  applySfSettingsBulk,
  getSfSettings,
  previewSfSettingsBulk,
  requeueSfLeadJobs,
  retrySfLeadJob,
  saveSfSettings,
  SF_BULK_MAX_PAGES,
  SF_REQUEUE_SPACING_SECONDS,
  sfJobKindOf,
  type SfBulkPreview,
  type SfBulkTarget,
  type SfSettingsInput,
} from "@/server/salesforce/admin";
import type { ActionState } from "@/lib/form-state";
import { bool, fail, isUuid, json, ok, pgCode, str, zodFieldErrors } from "@/server/ui/form";
import { adminError, audited, sentence } from "@/server/ui/admin";
import { SF_ACCOUNT_ID_RE, SF_CAMPAIGN_ID_RE, SF_FIELD_RE, SF_OWNER_ID_RE } from "@/lib/ids";
import { ISO_FIELD, SF_BUILTIN_SOURCES, SF_LEAD_MODES, type SfLeadMode } from "@/lib/salesforce";
import { SALESFORCE_JOB_KINDS } from "@/server/jobs/kinds";
import { retrySfJob, retrySfJobs, SfJobRetryError } from "@/server/salesforce/sf-jobs";

/**
 * Admin actions for Salesforce lead settings and the lead outbox. Each action parses the form
 * and delegates to src/server/salesforce/admin.ts, which requires the admin role, validates
 * the settings again and writes the audit entries in the same transaction as the change.
 */

const builtins = new Set<string>(SF_BUILTIN_SOURCES.map((s) => s.value));

const settingsSchema = z
  .object({
    createSfLead: z.boolean(),
    leadMode: z.enum(SF_LEAD_MODES, "Choose how bookings update Salesforce Leads."),
    isoAccountId: z.union([z.literal(""), z.string().regex(SF_ACCOUNT_ID_RE, "Account IDs start with 001 and are 15 or 18 characters.")]),
    campaignId: z.union([z.literal(""), z.string().regex(SF_CAMPAIGN_ID_RE, "Campaign IDs start with 701 and are 15 or 18 characters.")]),
    ownerMode: z.enum(["assigned_host", "fixed", "assignment_rules"]),
    ownerFixedId: z.union([z.literal(""), z.string().regex(SF_OWNER_ID_RE, "Use a User ID (005...) or Queue ID (00G...).")]),
    fieldMapping: z
      .array(z.object({ source: z.string().min(1, "Choose a source."), field: z.string().trim().regex(SF_FIELD_RE, "Use a Lead field API name, e.g. Company.") }))
      .max(60),
    staticValues: z
      .array(z.object({ key: z.string().trim().regex(SF_FIELD_RE, "Use a Lead field API name."), value: z.string().trim().max(255, "Keep values under 255 characters.") }))
      .max(40),
    createTask: z.boolean(),
    createNote: z.boolean(),
    setMeetingBookedFields: z.boolean(),
    logSkippedConverted: z.boolean(),
    partnerNotifyLeadCreated: z.boolean(),
    partnerDuplicateCheck: z.boolean(),
    partnerEmailTo: z.array(z.email("Enter valid email addresses, one per line.")).max(5, "Enter at most 5 recipients."),
    partnerEmailBcc: z.array(z.email("Enter valid email addresses.")).max(3, "Enter at most 3 BCC addresses."),
    partnerEmailReplyTo: z.union([z.literal(""), z.email("Enter a valid email address.")]),
    syncOwnerOnHostChange: z.boolean(),
  })
  .superRefine((v, ctx) => {
    if (v.ownerMode === "fixed" && !v.ownerFixedId) ctx.addIssue({ code: "custom", path: ["ownerFixedId"], message: "Enter the owner's User or Queue ID." });
    if ((v.partnerNotifyLeadCreated || v.partnerDuplicateCheck) && v.partnerEmailTo.length === 0) {
      ctx.addIssue({ code: "custom", path: ["partnerEmailTo"], message: "Add at least one partner recipient." });
    }
    // The log is not used in create mode, where its switch is disabled but still posts its value.
    if (v.logSkippedConverted && !v.isoAccountId && v.leadMode !== "create") {
      ctx.addIssue({ code: "custom", path: ["logSkippedConverted"], message: "Set the Lead source (ISO) first. The log row records it." });
    }
    const sources = new Set<string>();
    const fields = new Set<string>();
    v.fieldMapping.forEach((m, i) => {
      if (sources.has(m.source)) ctx.addIssue({ code: "custom", path: ["fieldMapping", i, "source"], message: "This source is mapped twice." });
      if (fields.has(m.field.toLowerCase())) ctx.addIssue({ code: "custom", path: ["fieldMapping", i, "field"], message: "This Lead field is mapped twice." });
      sources.add(m.source);
      fields.add(m.field.toLowerCase());
    });
    const keys = new Set<string>();
    v.staticValues.forEach((s, i) => {
      if (s.key === ISO_FIELD) ctx.addIssue({ code: "custom", path: ["staticValues", i, "key"], message: "Set the ISO with the Lead source field above." });
      if (keys.has(s.key.toLowerCase())) ctx.addIssue({ code: "custom", path: ["staticValues", i, "key"], message: "Duplicate field." });
      if (fields.has(s.key.toLowerCase())) ctx.addIssue({ code: "custom", path: ["staticValues", i, "key"], message: "This field is already mapped from booking data." });
      keys.add(s.key.toLowerCase());
    });
  });

/** Question keys a mapping may refer to: the variant's own questions, or the parent's when inherited. */
async function questionSources(user: SessionUser, eventTypeId: string, parentId: string | null): Promise<Set<string>> {
  return withSessionUser(user, async (tx) => {
    let owner = eventTypeId;
    if (parentId) {
      const [et] = await tx<{ overrides: string[] }[]>`select overrides from app.event_types where id = ${eventTypeId}`;
      if (et && !et.overrides.includes("questions")) owner = parentId;
    }
    const rows = await tx<{ key: string }[]>`select key from app.event_type_questions where event_type_id = ${owner}`;
    return new Set(rows.map((q) => `q:${q.key}`));
  });
}

/** Splits a list of addresses on whitespace, commas and semicolons; lowercased, without duplicates. */
function emailList(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\s,;]+/)
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}

/**
 * Field errors of a failed settings parse. An invalid address in a recipient list is reported
 * on the list field itself (partnerEmailTo, partnerEmailBcc), where the form shows it.
 */
function settingsFieldErrors(error: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, message] of Object.entries(zodFieldErrors(error))) {
    const list = /^(partnerEmailTo|partnerEmailBcc)\.\d+$/.exec(key);
    const k = list ? list[1] : key;
    if (!(k in out)) out[k] = message;
  }
  return out;
}

/** Parses the settings fields of SfSettingsForm. The page form and the bulk form share them. */
function parseSettingsForm(fd: FormData) {
  return settingsSchema.safeParse({
    createSfLead: bool(fd, "createSfLead"),
    leadMode: str(fd, "leadMode"),
    isoAccountId: str(fd, "isoAccountId"),
    campaignId: str(fd, "campaignId"),
    ownerMode: str(fd, "ownerMode"),
    ownerFixedId: str(fd, "ownerFixedId"),
    fieldMapping: json(fd, "fieldMapping") ?? [],
    staticValues: json(fd, "staticValues") ?? [],
    createTask: bool(fd, "createTask"),
    createNote: bool(fd, "createNote"),
    setMeetingBookedFields: bool(fd, "setMeetingBookedFields"),
    logSkippedConverted: bool(fd, "logSkippedConverted"),
    partnerNotifyLeadCreated: bool(fd, "partnerNotifyLeadCreated"),
    partnerDuplicateCheck: bool(fd, "partnerDuplicateCheck"),
    partnerEmailTo: emailList(str(fd, "partnerEmailTo")),
    partnerEmailBcc: emailList(str(fd, "partnerEmailBcc")),
    partnerEmailReplyTo: str(fd, "partnerEmailReplyTo"),
    syncOwnerOnHostChange: bool(fd, "syncOwnerOnHostChange"),
  });
}

function toSettingsInput(v: z.infer<typeof settingsSchema>): SfSettingsInput {
  return {
    createSfLead: v.createSfLead,
    leadMode: v.leadMode,
    isoAccountId: v.isoAccountId || null,
    fieldMapping: Object.fromEntries(v.fieldMapping.map((m) => [m.source, m.field])),
    staticValues: Object.fromEntries(v.staticValues.map((s) => [s.key, s.value])),
    campaignId: v.campaignId || null,
    ownerMode: v.ownerMode,
    ownerFixedId: v.ownerMode === "fixed" ? v.ownerFixedId : null,
    createTask: v.createTask,
    createNote: v.createNote,
    setMeetingBookedFields: v.setMeetingBookedFields,
    logSkippedConverted: v.logSkippedConverted,
    partnerNotifyLeadCreated: v.partnerNotifyLeadCreated,
    partnerDuplicateCheck: v.partnerDuplicateCheck,
    partnerEmailTo: v.partnerEmailTo,
    partnerEmailBcc: v.partnerEmailBcc,
    partnerEmailReplyTo: v.partnerEmailReplyTo || null,
    // The form shows the setting only for Assigned host; otherwise it is saved as off (spec 3.7).
    syncOwnerOnHostChange: v.ownerMode === "assigned_host" && v.syncOwnerOnHostChange,
  };
}

export async function saveSfSettingsAction(eventTypeId: string, _prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireAdmin();
  if (!isUuid(eventTypeId)) return fail("Booking page not found.");
  const parsed = parseSettingsForm(fd);
  if (!parsed.success) return fail("Please fix the highlighted fields.", settingsFieldErrors(parsed.error));
  const v = parsed.data;

  try {
    const view = await getSfSettings(user, eventTypeId);
    if (view.isVariant && !view.overridesParent) {
      return fail("This variant inherits Salesforce settings from its parent. Turn off inheritance first.");
    }
    const qKeys = await questionSources(user, eventTypeId, view.parentEventTypeId);
    const badIndex = v.fieldMapping.findIndex((m) => !builtins.has(m.source) && !qKeys.has(m.source));
    if (badIndex >= 0) {
      const src = v.fieldMapping[badIndex].source;
      return fail(`Mapping ${badIndex + 1} uses "${src}", which is not a booking field or a question on this booking page.`, {
        [`fieldMapping.${badIndex}.source`]: "Unknown source. Choose another or remove this mapping.",
      });
    }

    await audited(() => saveSfSettings(user, eventTypeId, { ...toSettingsInput(v), ...(view.isVariant ? { overrideParent: true } : {}) }));
  } catch (err) {
    return adminError(err);
  }
  revalidatePath(`/admin/event-types/${eventTypeId}/salesforce`);
  revalidatePath("/admin/salesforce/lead-routing");
  return ok(v.createSfLead ? SAVED_MESSAGE[v.leadMode] : "Saved. Bookings are not sent to Salesforce.");
}

const SAVED_MESSAGE: Record<SfLeadMode, string> = {
  match_or_create: "Saved. New bookings will update the invitee's open Lead, or create one.",
  update_only: "Saved. New bookings will update the invitee's open Lead.",
  create: "Saved. New bookings will create a Salesforce Lead.",
};

const RETRY_ERRORS: Record<string, string> = {
  "55000": "Only failed or dead jobs can be retried.",
  "22023": "Invalid retry request.",
  BTC01: "This booking was rescheduled. Retry the Salesforce job of the new booking instead.",
};

/** Messages for the refusals of retrySfJob() and retrySfJobs() (src/server/salesforce/sf-jobs.ts). */
function sfJobRetryError(err: unknown): ActionState | null {
  if (!(err instanceof SfJobRetryError)) return null;
  if (err.code === "forbidden") return fail("You do not have permission to do that.");
  return fail(sentence(err.message));
}

/**
 * Retries one failed or dead Salesforce lane job. Lead create jobs keep their own retry
 * (retrySfLeadJob, audited as sf_lead_job.retry); the other kinds go through app.retry_sf_job
 * with its refusals (retrySfJob, audited as sf_job.retry).
 */
export async function retrySfJobAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireAdmin();
  const jobId = str(fd, "jobId");
  if (!isUuid(jobId)) return fail("Invalid job.");
  let res;
  try {
    const kind = await sfJobKindOf(user, jobId);
    if (!kind) return fail("Job not found.");
    res = kind === "sf_lead_create" ? await audited(() => retrySfLeadJob(user, jobId), user) : await audited(() => retrySfJob(user, jobId), user);
  } catch (err) {
    const known = sfJobRetryError(err);
    if (known) return known;
    const code = pgCode(err);
    if (code && RETRY_ERRORS[code]) return fail(RETRY_ERRORS[code]);
    return adminError(err);
  }
  revalidatePath("/admin/salesforce/jobs");
  revalidatePath("/admin");
  return ok(`Job queued for retry. It now has up to ${res.maxAttempts - res.attempts} more attempts.`);
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** Re-queues every failed or dead lead job, or only those of one booking (bookingId). */
export async function requeueSfJobsAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireAdmin();
  const bookingId = str(fd, "bookingId");
  if (bookingId && !isUuid(bookingId)) return fail("Invalid booking.");
  let res;
  try {
    res = await audited(() => requeueSfLeadJobs(user, bookingId ? { bookingId } : {}));
  } catch (err) {
    return adminError(err);
  }
  revalidatePath("/admin/salesforce/jobs");
  revalidatePath("/admin");
  if (!res.requeued.length && !res.skipped.length) return ok("There are no failed or dead jobs to retry.");
  const rescheduled = res.skipped.filter((s) => s.reason === "rescheduled").length;
  const changed = res.skipped.length - rescheduled;
  return ok(
    [
      `${count(res.requeued.length, "job")} queued for retry.`,
      res.requeued.length > 1 ? `They run one every ${SF_REQUEUE_SPACING_SECONDS} seconds, oldest first.` : "",
      rescheduled ? `${count(rescheduled, "job")} skipped because the booking was rescheduled; the new booking's job handles the lead.` : "",
      changed ? `${count(changed, "job")} skipped because they are no longer failed or dead.` : "",
      res.more ? "More failed jobs remain. Run the retry again." : "",
    ]
      .filter(Boolean)
      .join(" "),
  );
}

/** State of the bulk settings form. A preview carries the pages the settings would change. */
export type SfBulkActionState = ActionState & { preview?: SfBulkPreview };

function parseBulkTarget(fd: FormData): { target: SfBulkTarget } | { fieldErrors: Record<string, string> } {
  const kind = str(fd, "target");
  if (kind === "without_settings") return { target: { kind } };
  if (kind === "personal") {
    const ownerUserId = str(fd, "ownerUserId");
    if (ownerUserId && !isUuid(ownerUserId)) return { fieldErrors: { ownerUserId: "Choose an owner from the list." } };
    return { target: ownerUserId ? { kind, ownerUserId } : { kind } };
  }
  if (kind === "team") {
    const teamId = str(fd, "teamId");
    if (teamId && !isUuid(teamId)) return { fieldErrors: { teamId: "Choose a team from the list." } };
    return { target: teamId ? { kind, teamId } : { kind } };
  }
  if (kind === "list") {
    const pages = str(fd, "pages").split(/[\s,]+/).filter(Boolean);
    if (!pages.length) return { fieldErrors: { pages: "Enter at least one booking page link or page ID." } };
    if (pages.length > SF_BULK_MAX_PAGES) return { fieldErrors: { pages: `Enter at most ${SF_BULK_MAX_PAGES} pages.` } };
    if (pages.some((p) => p.length > 500)) return { fieldErrors: { pages: "One of the entries is too long. Use one link or ID per line." } };
    return { target: { kind, pages } };
  }
  return { fieldErrors: { target: "Choose which pages to update." } };
}

/**
 * Bulk Salesforce settings. intent=preview lists the pages the target matches; intent=apply
 * applies the settings to the pages confirmed in that preview (confirmedIds). Uses the same
 * settings fields and validation as the page form; question mappings are refused because
 * questions differ per page.
 */
export async function bulkSfSettingsAction(_prev: ActionState, fd: FormData): Promise<SfBulkActionState> {
  const user = await requireAdmin();
  const parsed = parseSettingsForm(fd);
  const t = parseBulkTarget(fd);
  if (!parsed.success || "fieldErrors" in t) {
    return fail("Please fix the highlighted fields.", {
      ...(parsed.success ? {} : settingsFieldErrors(parsed.error)),
      ...("fieldErrors" in t ? t.fieldErrors : {}),
    });
  }
  const v = parsed.data;
  const questionIndex = v.fieldMapping.findIndex((m) => !builtins.has(m.source));
  if (questionIndex >= 0) {
    return fail(`Mapping ${questionIndex + 1} uses a booking question. Questions differ per page, so map them in each page's own settings.`, {
      [`fieldMapping.${questionIndex}.source`]: "Choose a booking field.",
    });
  }

  try {
    if (str(fd, "intent") !== "apply") {
      const preview = await previewSfSettingsBulk(user, t.target);
      return { ...ok(`Preview ready: ${count(preview.pages.length, "page")} match.`), preview };
    }
    const ids = z.array(z.string().uuid()).min(1).max(SF_BULK_MAX_PAGES).safeParse(json(fd, "confirmedIds"));
    if (!ids.success) return fail("Preview the pages first, then apply.");
    const res = await audited(() =>
      applySfSettingsBulk(user, {
        target: t.target,
        template: toSettingsInput(v),
        replaceExisting: bool(fd, "replaceExisting"),
        eventTypeIds: ids.data,
      }),
    );
    revalidatePath("/admin/salesforce/lead-routing");
    revalidatePath("/admin/salesforce/bulk");
    const applied = res.created.length + res.replaced.length;
    return ok(
      [
        applied
          ? `Salesforce settings applied to ${count(applied, "page")} (${res.created.length} new, ${res.replaced.length} replaced).`
          : "No pages were changed.",
        res.keptExisting.length ? `${count(res.keptExisting.length, "page")} already had settings and kept them.` : "",
        res.keptPartnerExtras.length
          ? `${count(res.keptPartnerExtras.length, "replaced page")} kept ${res.keptPartnerExtras.length === 1 ? "its" : "their"} own partner extras.`
          : "",
        res.notInTarget.length ? `${count(res.notInTarget.length, "page")} no longer matched the selection and were skipped.` : "",
      ]
        .filter(Boolean)
        .join(" "),
    );
  } catch (err) {
    return adminError(err);
  }
}

const bulkRetrySchema = z
  .object({
    kind: z.enum(SALESFORCE_JOB_KINDS, "Choose a Salesforce job kind."),
    from: z.iso.date("Choose a start date."),
    to: z.iso.date("Choose an end date."),
  })
  .refine((v) => v.from <= v.to, { path: ["to"], message: "The end date must be on or after the start date." });

/**
 * Retries up to 500 dead jobs of one kind created between two dates (inclusive, in the admin's
 * time zone), for example after an n8n outage. Each job keeps its own refusals (spec section 7).
 */
export async function retrySfJobsBulkAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireAdmin();
  const parsed = bulkRetrySchema.safeParse({ kind: str(fd, "kind"), from: str(fd, "from"), to: str(fd, "to") });
  if (!parsed.success) return fail("Please fix the highlighted fields.", zodFieldErrors(parsed.error));
  const { kind } = parsed.data;
  const from = DateTime.fromISO(parsed.data.from, { zone: user.timezone }).startOf("day");
  const to = DateTime.fromISO(parsed.data.to, { zone: user.timezone }).plus({ days: 1 }).startOf("day");
  let res;
  try {
    res = await audited(() => retrySfJobs(user, { kind, from: from.toJSDate(), to: to.toJSDate() }), user);
  } catch (err) {
    const known = sfJobRetryError(err);
    if (known) return known;
    return adminError(err);
  }
  revalidatePath("/admin/salesforce/jobs");
  revalidatePath("/admin");
  if (!res.retried && !res.refused) return ok("There are no dead jobs of that kind in that range.");
  return ok(
    [
      `${count(res.retried, "job")} queued for retry.`,
      res.refused ? `${count(res.refused, "job")} could not be retried (for example, its booking is no longer live).` : "",
      res.retried + res.refused >= 500 ? "Up to 500 jobs are retried at a time. Run it again for the rest." : "",
    ]
      .filter(Boolean)
      .join(" "),
  );
}
