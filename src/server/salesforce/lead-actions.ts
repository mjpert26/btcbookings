import { DateTime } from "luxon";
import { z } from "zod";

/**
 * Contract of the n8n workflow "BTC Scheduler - SF Lead Actions" (spec section 8,
 * n8n/sf-lead-actions.json). Requests are built by the owner sync (change_owner) and the rep
 * no-show checker and Task jobs (lead_status, create_task, clear_task) and sent with
 * postLeadAction() (src/server/salesforce/n8n-client.ts).
 *
 * Requests carry Salesforce Ids, picklist values, UTC times and employee emails only, never
 * merchant data. Responses carry Ids and picklist values only. Response schemas are lenient
 * about optional parts: a malformed optional part becomes null or empty instead of failing the
 * whole answer. The exception is lead_status's safety fields, which fail safe (see
 * leadStatusResponseSchema).
 */

export const LEAD_ACTIONS = ["change_owner", "lead_status", "create_task", "clear_task"] as const;
export type LeadActionName = (typeof LEAD_ACTIONS)[number];

/** n8n's SOQL datetime literal: UTC, whole seconds. */
export const SOQL_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** A Date as a SOQL datetime literal (floored to the second). */
export function soqlDateTime(at: Date): string {
  return new Date(Math.floor(at.getTime() / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

const LEAD_ID = /^00Q[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/;
const USER_ID = /^005[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/;
const TASK_ID = /^00T[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/;

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

/** A Salesforce user by email, or the admin-set override Id (app.salesforce_user_links). */
export type SfUserRef = { email: string; sfUserId: string | null };

type Envelope<A extends LeadActionName> = {
  source: "btc-scheduler";
  contract: 1;
  action: A;
  /** 8 to 200 characters; also sent as the Idempotency-Key header. */
  idempotencyKey: string;
  bookingId: string;
  /** 00Q, 15 or 18 characters. */
  leadId: string;
};

/** Key formats (spec 8.3 to 8.5). */
export const leadActionKey = {
  changeOwner: (bookingId: string, requestId: string) => `${bookingId}:sf_owner:${requestId}`,
  leadStatus: (bookingId: string, attempt: number) => `${bookingId}:rep_no_show_check:${attempt}`,
  followupStatus: (bookingId: string, checkId: string) => `${bookingId}:rep_no_show_followup:${checkId}`,
  createTask: (bookingId: string, noShowId: string) => `${bookingId}:sf_task:rep_no_show:${noShowId}`,
  clearTask: (bookingId: string, noShowId: string) => `${bookingId}:sf_task:rep_no_show_clear:${noShowId}`,
} as const;

export type ChangeOwnerRequest = Envelope<"change_owner"> & {
  newOwner: SfUserRef;
  /** 1 to 20 people who have been a host of the booking or its predecessors, the new owner included. */
  acceptableOwners: SfUserRef[];
  moveMeetingTask: boolean;
  /** True only for an admin re-sync with the override (spec 3.6). */
  overrideOwnerGuard: boolean;
  meeting: { startUtc: string; endUtc: string };
};

export type LeadStatusRequest = Envelope<"lead_status"> & {
  /** The meeting start, floored to the second (SOQL datetime). */
  since: string;
  rep: SfUserRef;
};

export type CreateTaskRequest = Envelope<"create_task"> & {
  kind: "rep_no_show";
  owner: SfUserRef;
  meeting: { startUtc: string; endUtc: string; timezone: string };
};

export type ClearTaskRequest = Envelope<"clear_task"> & {
  kind: "rep_no_show";
  /** 00T, 18 characters (booking_no_shows.sf_task_id). */
  taskId: string;
};

export type LeadActionRequest = ChangeOwnerRequest | LeadStatusRequest | CreateTaskRequest | ClearTaskRequest;
export type LeadActionRequestFor<A extends LeadActionName> = Extract<LeadActionRequest, { action: A }>;

const sfUserRef = z.object({ email: z.email().max(254), sfUserId: z.string().regex(USER_ID).nullable() }).strict();
const envelope = {
  source: z.literal("btc-scheduler"),
  contract: z.literal(1),
  idempotencyKey: z.string().min(8).max(200),
  bookingId: z.uuid(),
  leadId: z.string().regex(LEAD_ID),
};
const soqlDate = z.string().regex(SOQL_DATETIME_RE);

/** Strict request schemas, the same rules n8n's Verify Signature applies before any SOQL. */
export const leadActionRequestSchema = z.discriminatedUnion("action", [
  z
    .object({
      ...envelope,
      action: z.literal("change_owner"),
      newOwner: sfUserRef,
      acceptableOwners: z.array(sfUserRef).min(1).max(20),
      moveMeetingTask: z.boolean(),
      overrideOwnerGuard: z.boolean(),
      meeting: z.object({ startUtc: soqlDate, endUtc: soqlDate }).strict(),
    })
    .strict(),
  z.object({ ...envelope, action: z.literal("lead_status"), since: soqlDate, rep: sfUserRef }).strict(),
  z
    .object({
      ...envelope,
      action: z.literal("create_task"),
      kind: z.literal("rep_no_show"),
      owner: sfUserRef,
      meeting: z.object({ startUtc: soqlDate, endUtc: soqlDate, timezone: z.string().min(1).max(64) }).strict(),
    })
    .strict(),
  z.object({ ...envelope, action: z.literal("clear_task"), kind: z.literal("rep_no_show"), taskId: z.string().regex(TASK_ID) }).strict(),
]);

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

/** Known skip reasons of change_owner. Unknown reasons are passed through as strings. */
export const CHANGE_OWNER_SKIP_REASONS = [
  "owner_not_found",
  "owner_ambiguous",
  "owner_changed_elsewhere",
  "converted_lead",
  "lead_not_found",
  "lead_merged",
  "parking_owner",
  "hot_lead",
] as const;
export type ChangeOwnerSkipReason = (typeof CHANGE_OWNER_SKIP_REASONS)[number];

const nullableString = z.string().max(500).nullish().catch(null).transform((v) => v ?? null);
const problems = z.array(z.string().max(500)).nullish().catch([]).transform((v) => v ?? []);
const flag = z.boolean().nullish().catch(false).transform((v) => v ?? false);
const sfId = (re: RegExp) => z.string().regex(re).nullish().catch(null).transform((v) => v ?? null);

const common = {
  leadId: sfId(LEAD_ID),
  reason: nullableString,
  error: nullableString,
  retryable: flag,
  problems,
  replayed: flag,
};

export const changeOwnerResponseSchema = z.object({
  status: z.enum(["updated", "unchanged", "skipped", "error"]),
  action: z.literal("change_owner"),
  ...common,
  previousOwnerId: sfId(/^00[5G][A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/),
  ownerId: sfId(/^00[5G][A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/),
  ownerApplied: z.boolean().nullish().catch(null).transform((v) => v ?? null),
  taskMoved: z.number().int().min(0).nullish().catch(null).transform((v) => v ?? 0),
});
export type ChangeOwnerResponse = z.output<typeof changeOwnerResponseSchema>;

const picklist = z.string().max(255).nullish().catch(null).transform((v) => v ?? null);

/** An ISO 8601 date and time with Z or an offset; Salesforce writes "2026-12-10T15:00:00.000+0000". */
const SF_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/;

/** A Salesforce datetime, returned in UTC ("2026-12-10T15:00:00Z"). Anything else fails. */
const sfDateTime = z
  .string()
  .max(40)
  .regex(SF_DATETIME_RE)
  .transform((v, ctx) => {
    const at = DateTime.fromISO(v, { setZone: true });
    if (!at.isValid) {
      ctx.issues.push({ code: "custom", message: "Invalid datetime", input: v });
      return z.NEVER;
    }
    return at.toUTC().toISO({ suppressMilliseconds: true })!;
  });

// Safety fields of lead_status (spec 6.3 rules 1, 2, 5, 7, 10 and 11). Inside the schema,
// undefined means missing or malformed (unknown); null means not set. The final transform of
// leadStatusResponseSchema turns any unknown into truncated history.
const safetyFlag = z.boolean().optional().catch(undefined);
const safetyDateTime = sfDateTime.nullable().optional().catch(undefined);

const historyValue = z
  .union([z.string().max(255), z.boolean(), z.number()])
  .nullish()
  .catch(null)
  .transform((v) => (v === undefined || v === null ? null : String(v)));

export const leadChangeSchema = z.object({
  /** "Status", "csbs__Status_Detail__c", "leadConverted" or "Owner" (Owner rows carry Ids). */
  field: z.string().max(100),
  /** UTC. One change without a valid time fails the whole list (changes becomes null). */
  at: sfDateTime,
  actor: z.enum(["user", "integration"]),
  oldValue: historyValue,
  newValue: historyValue,
});
export type LeadChange = z.output<typeof leadChangeSchema>;

const leadStatusLeadSchema = z.object({
  isDeleted: safetyFlag,
  merged: safetyFlag,
  isConverted: safetyFlag,
  status: picklist,
  statusDetail: picklist,
  meetingBookedTime: safetyDateTime,
  noShowStampedAt: safetyDateTime,
  lastStatusChangeAt: safetyDateTime,
  lastStatusDetailChangeAt: safetyDateTime,
});

/**
 * lead_status answer (spec 8.4). The fields the rep no-show rule relies on never fail open: on
 * an "ok" answer, a lead object, lead flag, lead time, truncated flag, change list (including
 * any change's time) or otherRecords that is missing or malformed makes the history read as
 * truncated (rule 2: not_evaluated, history_unavailable), and problems gets one entry naming
 * those fields (names only, never values). The unknown flags then read false and the unknown
 * times null. Times are returned in UTC; null means the field is not set in Salesforce. A
 * missing truncated flag also reads true on other statuses, where rule 1 decides first.
 */
export const leadStatusResponseSchema = z
  .object({
    status: z.enum(["ok", "not_found", "error"]),
    action: z.literal("lead_status"),
    ...common,
    lead: leadStatusLeadSchema.nullish().catch(undefined),
    rep: z
    .object({ resolved: z.boolean(), userIds: z.array(z.string().regex(USER_ID)).max(50) })
    .nullish()
    .catch(null)
    .transform((v) => v ?? { resolved: false, userIds: [] }),
  owner: z
    .object({ atStart: sfId(/^00[5G][A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/), now: sfId(/^00[5G][A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/) })
    .nullish()
    .catch(null)
    .transform((v) => v ?? { atStart: null, now: null }),
  otherRecords: z
    .object({ openLeads: z.number().int().min(0), contacts: z.number().int().min(0) })
    .nullish()
    .catch(null)
    .transform((v) => v ?? null),
  /** A malformed change list is treated as truncated history (never as "no activity"). */
  changes: z.array(leadChangeSchema).max(500).nullish().catch(null),
  truncated: safetyFlag,
  })
  .transform(({ lead, truncated, ...rest }) => {
    const unknown: string[] = [];
    if (rest.status === "ok") {
      if (!lead) unknown.push("lead");
      else for (const [key, value] of Object.entries(lead)) if (value === undefined) unknown.push(`lead.${key}`);
      if (!rest.changes) unknown.push("changes");
      if (!rest.otherRecords) unknown.push("otherRecords");
      if (truncated === undefined) unknown.push("truncated");
    }
    return {
      ...rest,
      lead: lead
        ? {
            isDeleted: lead.isDeleted ?? false,
            merged: lead.merged ?? false,
            isConverted: lead.isConverted ?? false,
            status: lead.status,
            statusDetail: lead.statusDetail,
            meetingBookedTime: lead.meetingBookedTime ?? null,
            noShowStampedAt: lead.noShowStampedAt ?? null,
            lastStatusChangeAt: lead.lastStatusChangeAt ?? null,
            lastStatusDetailChangeAt: lead.lastStatusDetailChangeAt ?? null,
          }
        : null,
      truncated: truncated !== false || unknown.length > 0,
      problems: unknown.length ? [...rest.problems, `lead_status fields missing or malformed: ${unknown.join(", ")}`] : rest.problems,
    };
  });
export type LeadStatusResponse = z.output<typeof leadStatusResponseSchema>;

export const createTaskResponseSchema = z.object({
  status: z.enum(["created", "existing", "skipped", "error"]),
  action: z.literal("create_task"),
  ...common,
  taskId: sfId(TASK_ID),
  cleared: flag,
});
export type CreateTaskResponse = z.output<typeof createTaskResponseSchema>;

export const clearTaskResponseSchema = z.object({
  status: z.enum(["cleared", "skipped", "error"]),
  action: z.literal("clear_task"),
  ...common,
  taskId: sfId(TASK_ID),
});
export type ClearTaskResponse = z.output<typeof clearTaskResponseSchema>;

export type LeadActionResponseFor<A extends LeadActionName> = {
  change_owner: ChangeOwnerResponse;
  lead_status: LeadStatusResponse;
  create_task: CreateTaskResponse;
  clear_task: ClearTaskResponse;
}[A];

export const leadActionResponseSchemas: { [A in LeadActionName]: z.ZodType<LeadActionResponseFor<A>, unknown> } = {
  change_owner: changeOwnerResponseSchema,
  lead_status: leadStatusResponseSchema,
  create_task: createTaskResponseSchema,
  clear_task: clearTaskResponseSchema,
};

/**
 * The error body every action answers with on 4xx and 5xx (when n8n reached its response node).
 * `retryable` is null when the body does not say (missing or not a boolean); the client then
 * classifies by the HTTP status (src/server/salesforce/n8n-client.ts).
 */
export const leadActionErrorBodySchema = z.object({
  status: z.literal("error"),
  error: nullableString,
  retryable: z.boolean().nullish().catch(null).transform((v) => v ?? null),
  problems,
});
export type LeadActionErrorBody = z.output<typeof leadActionErrorBodySchema>;
