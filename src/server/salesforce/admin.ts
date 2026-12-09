import "server-only";
import { z } from "zod";
import { withUser, type Db, type Tx } from "@/server/db/client";
import { SALESFORCE_JOB_KINDS, type SalesforceJobKind } from "@/server/jobs/kinds";
import { CHANGE_OWNER_SKIP_REASONS } from "@/server/salesforce/lead-actions";
import { changedFields, maskEmail, writeAudit } from "@/server/audit";
import { sfLeadMaxAttempts } from "@/server/salesforce/retry";
import {
  getEffectiveSfSettings,
  ID_PREFIX,
  isSalesforceId,
  ISO_FIELD,
  PARTNER_EMAIL_MAX_BCC,
  PARTNER_EMAIL_MAX_TO,
  SF_LEAD_MODES,
  SF_SETTINGS_COLUMNS,
  SF_SETTINGS_OVERRIDE_KEY,
  SfSettingsError,
  validateFieldMapping,
  validateOwner,
  validateStaticValues,
  type SfLeadMode,
  type SfOwnerMode,
  type SfSettingsProvenance,
  type SfSettingsRow,
  type StaticValue,
} from "@/server/salesforce/settings";
import { DEFAULT_SF_LEAD_MODE } from "@/lib/salesforce";

/**
 * Admin server functions for Salesforce lead settings and the lead outbox. Every function
 * runs as the signed-in user under RLS (withUser) and additionally requires the admin role.
 * Changes are audited in the same transaction.
 */

export type Actor = { id: string };

export class ForbiddenError extends Error {
  constructor(message = "Admin access required") {
    super(message);
    this.name = "ForbiddenError";
  }
}

export class NotFoundError extends Error {
  constructor(message = "Not found") {
    super(message);
    this.name = "NotFoundError";
  }
}

async function assertAdmin(tx: Tx): Promise<void> {
  const [r] = await tx<{ ok: boolean }[]>`select app.is_admin() as ok`;
  if (!r?.ok) throw new ForbiddenError();
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export type SfSettingsDto = {
  eventTypeId: string;
  createSfLead: boolean;
  /** What n8n does with a booking: match_or_create, update_only or create. */
  leadMode: SfLeadMode;
  /** Lead source in BTC terms: the ISO Account (csbs__ISO__c). */
  isoAccountId: string | null;
  fieldMapping: Record<string, string>;
  /** Static Lead values other than csbs__ISO__c (for example the standard LeadSource picklist). */
  staticValues: Record<string, StaticValue>;
  campaignId: string | null;
  ownerMode: SfOwnerMode;
  ownerFixedId: string | null;
  createTask: boolean;
  createNote: boolean;
  setMeetingBookedFields: boolean;
  /** Partner extras (docs/partner-extras.md). */
  logSkippedConverted: boolean;
  partnerNotifyLeadCreated: boolean;
  partnerDuplicateCheck: boolean;
  partnerEmailTo: string[];
  partnerEmailBcc: string[];
  partnerEmailReplyTo: string | null;
  /** Change the Lead owner when an admin or team admin changes the host (spec 3.7). */
  syncOwnerOnHostChange: boolean;
  updatedBy: string | null;
  updatedAt: string | null;
};

export type SfSettingsView = {
  eventTypeId: string;
  parentEventTypeId: string | null;
  isVariant: boolean;
  /** True when a variant lists sf_settings in its overrides (uses its own row). */
  overridesParent: boolean;
  own: SfSettingsDto | null;
  parent: SfSettingsDto | null;
  effective: SfSettingsDto | null;
  provenance: SfSettingsProvenance;
};

function toDto(row: SfSettingsRow | null | undefined): SfSettingsDto | null {
  if (!row) return null;
  const { [ISO_FIELD]: iso, ...rest } = row.static_values ?? {};
  return {
    eventTypeId: row.event_type_id,
    createSfLead: row.create_sf_lead,
    leadMode: row.lead_mode,
    isoAccountId: typeof iso === "string" ? iso : null,
    fieldMapping: row.field_mapping ?? {},
    staticValues: rest,
    campaignId: row.campaign_id,
    ownerMode: row.owner_mode,
    ownerFixedId: row.owner_fixed_id,
    createTask: row.create_task,
    createNote: row.create_note,
    setMeetingBookedFields: row.set_meeting_booked_fields,
    logSkippedConverted: row.log_skipped_converted,
    partnerNotifyLeadCreated: row.partner_notify_lead_created,
    partnerDuplicateCheck: row.partner_duplicate_check,
    partnerEmailTo: row.partner_email_to ?? [],
    partnerEmailBcc: row.partner_email_bcc ?? [],
    partnerEmailReplyTo: row.partner_email_reply_to,
    syncOwnerOnHostChange: row.sync_owner_on_host_change,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

async function loadEventType(tx: Tx, eventTypeId: string) {
  const [et] = await tx<{ id: string; parent_event_type_id: string | null; overrides: string[] }[]>`
    select id, parent_event_type_id, overrides from app.event_types where id = ${eventTypeId}
  `;
  if (!et) throw new NotFoundError("Booking page not found");
  return et;
}

async function loadRow(tx: Tx, eventTypeId: string | null): Promise<SfSettingsRow | null> {
  if (!eventTypeId) return null;
  const [row] = await tx<SfSettingsRow[]>`
    select ${tx(SF_SETTINGS_COLUMNS as unknown as string[])} from app.event_type_sf_settings where event_type_id = ${eventTypeId}
  `;
  return row ?? null;
}

async function readView(tx: Tx, eventTypeId: string): Promise<SfSettingsView> {
  const et = await loadEventType(tx, eventTypeId);
  const own = await loadRow(tx, et.id);
  const parent = await loadRow(tx, et.parent_event_type_id);
  const eff = await getEffectiveSfSettings(et.id, tx);
  return {
    eventTypeId: et.id,
    parentEventTypeId: et.parent_event_type_id,
    isVariant: et.parent_event_type_id !== null,
    overridesParent: et.overrides.includes(SF_SETTINGS_OVERRIDE_KEY),
    own: toDto(own),
    parent: toDto(parent),
    effective: toDto(eff.settings),
    provenance: eff.provenance,
  };
}

export async function getSfSettings(actor: Actor, eventTypeId: string): Promise<SfSettingsView> {
  z.string().uuid().parse(eventTypeId);
  return withUser(actor.id, async (tx) => {
    await assertAdmin(tx);
    return readView(tx, eventTypeId);
  });
}

const optionalId = z
  .string()
  .trim()
  .nullish()
  .transform((v) => (v ? v : null));

/** One partner email address, trimmed and lowercased. */
const partnerEmail = z.string().trim().toLowerCase().max(254).pipe(z.email());

export const sfSettingsInputSchema = z
  .object({
    createSfLead: z.boolean(),
    /** Omitted: an existing row keeps its mode and a new row gets the column default (match_or_create). */
    leadMode: z.enum(SF_LEAD_MODES).optional(),
    isoAccountId: optionalId.refine((v) => v === null || isSalesforceId(v, [ID_PREFIX.account]), {
      message: "ISO must be an Account Id (001...)",
    }),
    fieldMapping: z.record(z.string().max(80), z.string().max(80)).default({}),
    staticValues: z
      .record(z.string().max(80), z.union([z.string().max(1000), z.number(), z.boolean(), z.null()]))
      .default({}),
    campaignId: optionalId.refine((v) => v === null || isSalesforceId(v, [ID_PREFIX.campaign]), {
      message: "Campaign Id must start with 701",
    }),
    ownerMode: z.enum(["assigned_host", "fixed", "assignment_rules"]),
    ownerFixedId: optionalId,
    createTask: z.boolean().default(false),
    createNote: z.boolean().default(false),
    setMeetingBookedFields: z.boolean().default(false),
    /** Partner extras (docs/partner-extras.md). All off by default. */
    logSkippedConverted: z.boolean().default(false),
    partnerNotifyLeadCreated: z.boolean().default(false),
    partnerDuplicateCheck: z.boolean().default(false),
    partnerEmailTo: z.array(partnerEmail).max(PARTNER_EMAIL_MAX_TO).default([]),
    partnerEmailBcc: z.array(partnerEmail).max(PARTNER_EMAIL_MAX_BCC).default([]),
    partnerEmailReplyTo: partnerEmail.nullish().transform((v) => v ?? null),
    /**
     * "Change the Salesforce Lead owner when the host changes" (spec 3.7). Omitted: the stored
     * value is kept (false for a new row). Saved as false unless ownerMode is assigned_host.
     */
    syncOwnerOnHostChange: z.boolean().optional(),
    /** Variants only: true uses the variant's own row, false inherits the parent's. */
    overrideParent: z.boolean().optional(),
  })
  .strict();
export type SfSettingsInput = z.input<typeof sfSettingsInputSchema>;

export class SfSettingsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SfSettingsValidationError";
  }
}

function normalizeInput(raw: SfSettingsInput) {
  const parsed = sfSettingsInputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new SfSettingsValidationError(parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "));
  }
  const input = parsed.data;
  if (Object.keys(input.staticValues).some((k) => k.toLowerCase() === ISO_FIELD.toLowerCase())) {
    throw new SfSettingsValidationError(`Set the ISO with isoAccountId, not staticValues.${ISO_FIELD}`);
  }
  const staticValues: Record<string, StaticValue> = { ...input.staticValues };
  if (input.isoAccountId) staticValues[ISO_FIELD] = input.isoAccountId;
  const ownerFixedId = input.ownerMode === "fixed" ? input.ownerFixedId : null;
  try {
    validateFieldMapping(input.fieldMapping);
    validateStaticValues(staticValues);
    validateOwner(input.ownerMode, ownerFixedId);
  } catch (err) {
    if (err instanceof SfSettingsError) throw new SfSettingsValidationError(err.message);
    throw err;
  }
  // Partner recipients: no address twice, and none in both To and BCC.
  const partnerEmailTo = [...new Set(input.partnerEmailTo)];
  const partnerEmailBcc = [...new Set(input.partnerEmailBcc)].filter((e) => !partnerEmailTo.includes(e));
  if ((input.partnerNotifyLeadCreated || input.partnerDuplicateCheck) && partnerEmailTo.length === 0) {
    throw new SfSettingsValidationError("partnerEmailTo: add at least one recipient");
  }
  // The Skipped Converted log row records the page's ISO. The option may be stored in
  // create mode, where the payload builder turns it off, so the ISO is not required there.
  if (input.logSkippedConverted && !input.isoAccountId && input.leadMode !== "create") {
    throw new SfSettingsValidationError("logSkippedConverted: set the Lead source (ISO) first");
  }
  // null keeps the stored value; leaving assigned_host always turns it off (spec 3.7).
  const syncOwnerOnHostChange = input.ownerMode === "assigned_host" ? (input.syncOwnerOnHostChange ?? null) : false;
  return { ...input, staticValues, ownerFixedId, partnerEmailTo, partnerEmailBcc, syncOwnerOnHostChange };
}

/**
 * Flat snapshot of a settings view for field-level audit diffs. Own-row fields are null when
 * the event type has no own row (a variant that inherits, or no settings yet).
 */
function auditSnapshot(v: SfSettingsView): Record<string, unknown> {
  const own = v.own;
  return {
    overridesParent: v.overridesParent,
    provenance: v.provenance,
    effectiveCreateSfLead: v.effective?.createSfLead ?? false,
    hasOwnSettings: own !== null,
    createSfLead: own?.createSfLead ?? null,
    leadMode: own?.leadMode ?? null,
    isoAccountId: own?.isoAccountId ?? null,
    fieldMapping: own?.fieldMapping ?? null,
    staticValues: own?.staticValues ?? null,
    campaignId: own?.campaignId ?? null,
    ownerMode: own?.ownerMode ?? null,
    ownerFixedId: own?.ownerFixedId ?? null,
    createTask: own?.createTask ?? null,
    createNote: own?.createNote ?? null,
    setMeetingBookedFields: own?.setMeetingBookedFields ?? null,
    logSkippedConverted: own?.logSkippedConverted ?? null,
    partnerNotifyLeadCreated: own?.partnerNotifyLeadCreated ?? null,
    partnerDuplicateCheck: own?.partnerDuplicateCheck ?? null,
    partnerEmailTo: own?.partnerEmailTo ?? null,
    partnerEmailBcc: own?.partnerEmailBcc ?? null,
    partnerEmailReplyTo: own?.partnerEmailReplyTo ?? null,
    syncOwnerOnHostChange: own?.syncOwnerOnHostChange ?? null,
  };
}

/** Audit snapshot keys that hold partner addresses. */
const PARTNER_ADDRESS_KEYS = new Set(["partnerEmailTo", "partnerEmailBcc", "partnerEmailReplyTo"]);

/**
 * Partner addresses as the audit log stores them: masked to the first character and domain
 * (maskEmail). Managers can read the audit log (REST API, MCP and Admin > Audit), while the
 * addresses themselves are admin-only (row level security on event_type_sf_settings).
 */
function maskPartnerAddresses(o: Record<string, unknown>): Record<string, unknown> {
  const mask = (v: unknown) => (Array.isArray(v) ? v.map((e) => maskEmail(String(e))) : typeof v === "string" ? maskEmail(v) : v);
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, PARTNER_ADDRESS_KEYS.has(k) ? mask(v) : v]));
}

/**
 * sf_settings.update with the fields that changed between two views of a page's settings.
 * Changes are found on the real values, so replacing an address with another that has the
 * same mask is still recorded; the entry stores the masked partner addresses. Nothing is
 * written when nothing changed.
 */
async function writeSettingsAuditDiff(tx: Tx, actorId: string, eventTypeId: string, before: SfSettingsView, after: SfSettingsView): Promise<void> {
  const diff = changedFields(auditSnapshot(before), auditSnapshot(after));
  if (!diff) return;
  await writeAudit(tx, {
    actorUserId: actorId,
    action: "sf_settings.update",
    entityType: "event_type_sf_settings",
    entityId: eventTypeId,
    before: maskPartnerAddresses(diff.before),
    after: maskPartnerAddresses(diff.after),
  });
}

/**
 * Saves the Salesforce settings of an event type.
 *
 * For a variant, overrideParent decides inheritance: true writes the variant's own row and
 * adds "sf_settings" to its overrides; false removes the override so the parent's row
 * applies again (the variant's own row, if any, is kept untouched for later reuse and the
 * other input fields are ignored). For a non-variant overrideParent is ignored.
 */
export async function saveSfSettings(actor: Actor, eventTypeId: string, raw: SfSettingsInput): Promise<SfSettingsView> {
  z.string().uuid().parse(eventTypeId);
  const input = normalizeInput(raw);
  return withUser(actor.id, async (tx) => {
    await assertAdmin(tx);
    const before = await readView(tx, eventTypeId);
    const inherit = before.isVariant && input.overrideParent === false;

    if (before.isVariant) {
      await tx`
        update app.event_types set overrides = ${
          inherit
            ? tx`array_remove(overrides, ${SF_SETTINGS_OVERRIDE_KEY})`
            : tx`(select array_agg(distinct o) from unnest(array_append(overrides, ${SF_SETTINGS_OVERRIDE_KEY})) o)`
        }
        where id = ${eventTypeId}
      `;
    }

    if (!inherit) {
      const leadMode = input.leadMode ?? null;
      await tx`
        insert into app.event_type_sf_settings as s
          (event_type_id, create_sf_lead, lead_mode, field_mapping, static_values, campaign_id, owner_mode, owner_fixed_id,
           create_task, create_note, set_meeting_booked_fields,
           log_skipped_converted, partner_notify_lead_created, partner_duplicate_check,
           partner_email_to, partner_email_bcc, partner_email_reply_to, sync_owner_on_host_change, updated_by)
        values (${eventTypeId}, ${input.createSfLead}, coalesce(${leadMode}::app.sf_lead_mode, ${DEFAULT_SF_LEAD_MODE}::app.sf_lead_mode),
                ${tx.json(input.fieldMapping)}, ${tx.json(input.staticValues as never)},
                ${input.campaignId}, ${input.ownerMode}, ${input.ownerFixedId},
                ${input.createTask}, ${input.createNote}, ${input.setMeetingBookedFields},
                ${input.logSkippedConverted}, ${input.partnerNotifyLeadCreated}, ${input.partnerDuplicateCheck},
                ${input.partnerEmailTo}::text[], ${input.partnerEmailBcc}::text[], ${input.partnerEmailReplyTo}::text,
                coalesce(${input.syncOwnerOnHostChange}::boolean, false), ${actor.id})
        on conflict (event_type_id) do update set
          create_sf_lead = excluded.create_sf_lead,
          lead_mode = coalesce(${leadMode}::app.sf_lead_mode, s.lead_mode),
          field_mapping = excluded.field_mapping,
          static_values = excluded.static_values,
          campaign_id = excluded.campaign_id,
          owner_mode = excluded.owner_mode,
          owner_fixed_id = excluded.owner_fixed_id,
          create_task = excluded.create_task,
          create_note = excluded.create_note,
          set_meeting_booked_fields = excluded.set_meeting_booked_fields,
          log_skipped_converted = excluded.log_skipped_converted,
          partner_notify_lead_created = excluded.partner_notify_lead_created,
          partner_duplicate_check = excluded.partner_duplicate_check,
          partner_email_to = excluded.partner_email_to,
          partner_email_bcc = excluded.partner_email_bcc,
          partner_email_reply_to = excluded.partner_email_reply_to,
          sync_owner_on_host_change = coalesce(${input.syncOwnerOnHostChange}::boolean, s.sync_owner_on_host_change),
          updated_by = excluded.updated_by
      `;
    }

    const after = await readView(tx, eventTypeId);
    // Field-level diff: only the settings that changed are recorded. A save that changes
    // nothing writes no update entry.
    await writeSettingsAuditDiff(tx, actor.id, eventTypeId, before, after);
    const wasOn = before.effective?.createSfLead ?? false;
    const isOn = after.effective?.createSfLead ?? false;
    if (wasOn !== isOn) {
      await writeAudit(tx, {
        actorUserId: actor.id,
        action: "sf_settings.toggle",
        entityType: "event_type_sf_settings",
        entityId: eventTypeId,
        before: { createSfLead: wasOn },
        after: { createSfLead: isOn },
      });
    }
    return after;
  });
}

// ---------------------------------------------------------------------------
// Bulk settings
// ---------------------------------------------------------------------------

/** Most entries in an explicit page list, and most pages one apply may confirm. */
export const SF_BULK_MAX_PAGES = 2000;

/**
 * Pages a bulk apply targets. Only pages that use their own settings row are changed: every
 * page that is not a language variant, and variants that override the parent's settings.
 * Variants that inherit keep inheriting, so they follow whatever their parent gets.
 *   without_settings  pages that have no settings yet
 *   personal          personal pages, optionally of one owner
 *   team              team pages, optionally of one team
 *   list              an explicit list of event type ids or booking page links
 */
export const sfBulkTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("without_settings") }).strict(),
  z.object({ kind: z.literal("personal"), ownerUserId: z.string().uuid().optional() }).strict(),
  z.object({ kind: z.literal("team"), teamId: z.string().uuid().optional() }).strict(),
  z.object({ kind: z.literal("list"), pages: z.array(z.string().trim().min(1).max(500)).min(1).max(SF_BULK_MAX_PAGES) }).strict(),
]);
export type SfBulkTarget = z.infer<typeof sfBulkTargetSchema>;

export type SfPageRef =
  | { kind: "id"; id: string }
  | { kind: "path"; ownerKind: "user" | "team"; ownerSlug: string; eventSlug: string; language: string };

const UUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$/;
const LANGUAGE_RE = /^[a-z]{2}$/;

/**
 * Reads one entry of an explicit page list: an event type id (also inside an admin URL such
 * as /admin/event-types/<id>/salesforce), or a booking page link such as
 * https://book.bigthinkcapital.com/rgrowth/intro-call, /jane-doe/consult, /jane-doe/consult/es or
 * /rgrowth/jane-doe/intro-call (the team's page). Returns null when the entry is neither.
 */
export function parsePageRef(entry: string): SfPageRef | null {
  const text = entry.trim();
  if (!text) return null;
  const id = text.match(UUID_IN_TEXT);
  if (id) return { kind: "id", id: id[0].toLowerCase() };
  let path: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    try {
      path = new URL(text).pathname;
    } catch {
      return null;
    }
  } else {
    path = text.replace(/[?#].*$/, "");
  }
  const segments = path.split("/").filter(Boolean).map((s) => s.toLowerCase());
  // A link pasted without its scheme starts with the host name.
  if (segments[0]?.includes(".")) segments.shift();
  // Former team addresses (/t/{team}/...) still parse. A top-level address names a person or a
  // team (one namespace), so it is matched against both ("user" below).
  const team = segments[0] === "t";
  let rest = team ? segments.slice(1) : segments;
  let teamMember = false;
  // /{team}/{person}/{type}[/{language}]: the team's page.
  if (rest.length === 4 || (rest.length === 3 && !LANGUAGE_RE.test(rest[2]))) {
    if (!SLUG_RE.test(rest[1])) return null;
    rest = [rest[0], ...rest.slice(2)];
    teamMember = true;
  }
  if (rest.length < 2 || rest.length > 3) return null;
  const [ownerSlug, eventSlug, language = "en"] = rest;
  if (!SLUG_RE.test(ownerSlug) || !SLUG_RE.test(eventSlug) || !LANGUAGE_RE.test(language)) return null;
  return { kind: "path", ownerKind: team || teamMember ? "team" : "user", ownerSlug, eventSlug, language };
}

export type SfBulkPage = {
  eventTypeId: string;
  name: string;
  language: string;
  path: string;
  /** "Team: <name>" or the owner's name. */
  owner: string;
  isActive: boolean;
  isVariant: boolean;
  /** The page already has its own settings row; it is kept unless replaceExisting is set. */
  hasSettings: boolean;
  createSfLead: boolean | null;
  leadMode: SfLeadMode | null;
  /** Booking-question mappings in the page's own row. A replace keeps them (see mergeQuestionMappings). */
  questionMappings: number;
  /** The page's partner extras switches; null without settings. A replace keeps them unless the template turns them on. */
  partnerExtras: { logSkippedConverted: boolean; partnerNotifyLeadCreated: boolean; partnerDuplicateCheck: boolean } | null;
};

export type SfBulkPreview = {
  /** Pages the settings would be applied to, in display order. */
  pages: SfBulkPage[];
  /** Language variants in the target that inherit their parent's settings. Never changed. */
  inheriting: { eventTypeId: string; name: string; language: string; path: string }[];
  /** Entries of an explicit list that match no page. */
  unmatched: string[];
};

type BulkPageRow = {
  id: string;
  name: string;
  language: string;
  slug: string;
  is_active: boolean;
  parent_event_type_id: string | null;
  overrides: string[];
  team_name: string | null;
  team_slug: string | null;
  owner_name: string | null;
  owner_slug: string | null;
  path: string;
  /** Slugs of the people a shared meeting type is assigned to (empty for other pages). */
  assignee_slugs: string[];
  inherits: boolean;
  has_settings: boolean;
  create_sf_lead: boolean | null;
  lead_mode: SfLeadMode | null;
  question_mappings: number;
  log_skipped_converted: boolean | null;
  partner_notify_lead_created: boolean | null;
  partner_duplicate_check: boolean | null;
};

/** Slugs of the people the shared meeting type `et` is assigned to, as a text[] (empty otherwise). */
function assigneeSlugs(tx: Tx) {
  return tx`array(
    select au.slug from app.event_type_assignments a join app.users au on au.id = a.user_id
    where a.event_type_id = et.id and et.owner_user_id is null and et.team_id is null
    order by au.slug
  )`;
}

/** SQL condition on et (event_types), t (teams), u (owner) and s (own settings row). */
function targetFilter(tx: Tx, target: SfBulkTarget, refs: SfPageRef[]) {
  switch (target.kind) {
    // Personal pages merged into a shared meeting type are only reached by id or link.
    case "without_settings":
      return tx`s.event_type_id is null and et.merged_into_event_type_id is null`;
    case "personal":
      return target.ownerUserId
        ? tx`et.owner_user_id = ${target.ownerUserId} and et.merged_into_event_type_id is null`
        : tx`et.owner_user_id is not null and et.merged_into_event_type_id is null`;
    case "team":
      return target.teamId ? tx`et.team_id = ${target.teamId}` : tx`et.team_id is not null`;
    case "list": {
      const ids = [...new Set(refs.flatMap((r) => (r.kind === "id" ? [r.id] : [])))];
      const paths = refs.flatMap((r) => (r.kind === "path" ? [r] : []));
      const byId = ids.length ? tx`et.id = any(${ids}::uuid[])` : tx`false`;
      const byPath = paths.length
        ? tx`exists (
            select 1
            from unnest(${paths.map((p) => p.ownerKind)}::text[], ${paths.map((p) => p.ownerSlug)}::text[],
                        ${paths.map((p) => p.eventSlug)}::text[], ${paths.map((p) => p.language)}::text[])
                 as r(owner_kind, owner_slug, event_slug, lang)
            where et.slug = r.event_slug and et.language = r.lang
              and (
                t.slug = r.owner_slug
                or (r.owner_kind = 'user' and (u.slug = r.owner_slug or r.owner_slug = any (${assigneeSlugs(tx)})))
              )
          )`
        : tx`false`;
      return tx`(${byId} or ${byPath})`;
    }
  }
}

async function resolveBulkTarget(tx: Tx, target: SfBulkTarget): Promise<{ rows: BulkPageRow[]; unmatched: string[] }> {
  const refs = target.kind === "list" ? target.pages.map((entry) => ({ entry, ref: parsePageRef(entry) })) : [];
  const filter = targetFilter(
    tx,
    target,
    refs.flatMap((r) => (r.ref ? [r.ref] : [])),
  );
  const rows = await tx<BulkPageRow[]>`
    select et.id, et.name, et.language, et.slug, et.is_active, et.parent_event_type_id, et.overrides,
           t.name as team_name, t.slug as team_slug, u.name as owner_name, u.slug as owner_slug,
           (case when et.team_id is not null then '/' || t.slug when et.owner_user_id is not null then '/' || u.slug else '/{person}' end)
             || '/' || et.slug || (case when et.language = 'en' then '' else '/' || et.language end) as path,
           ${assigneeSlugs(tx)} as assignee_slugs,
           (et.parent_event_type_id is not null and not (${SF_SETTINGS_OVERRIDE_KEY} = any (et.overrides))) as inherits,
           (s.event_type_id is not null) as has_settings,
           s.create_sf_lead, s.lead_mode::text as lead_mode,
           (select count(*)::int from jsonb_object_keys(coalesce(s.field_mapping, '{}'::jsonb)) k where k like 'q:%') as question_mappings,
           s.log_skipped_converted, s.partner_notify_lead_created, s.partner_duplicate_check
    from app.event_types et
    left join app.teams t on t.id = et.team_id
    left join app.users u on u.id = et.owner_user_id
    left join app.event_type_sf_settings s on s.event_type_id = et.id
    where ${filter}
    order by coalesce(t.name, u.name), et.name, et.language, et.id
  `;
  const unmatched = refs
    .filter(({ ref }) => {
      if (!ref) return true;
      if (ref.kind === "id") return !rows.some((r) => r.id === ref.id);
      return !rows.some(
        (r) =>
          r.slug === ref.eventSlug &&
          r.language === ref.language &&
          (r.team_slug === ref.ownerSlug ||
            (ref.ownerKind === "user" && (r.owner_slug === ref.ownerSlug || r.assignee_slugs.includes(ref.ownerSlug)))),
      );
    })
    .map(({ entry }) => entry);
  return { rows, unmatched };
}

function toBulkPage(r: BulkPageRow): SfBulkPage {
  return {
    eventTypeId: r.id,
    name: r.name,
    language: r.language,
    path: r.path,
    owner: r.team_name ? `Team: ${r.team_name}` : (r.owner_name ?? "Shared meeting type"),
    isActive: r.is_active,
    isVariant: r.parent_event_type_id !== null,
    hasSettings: r.has_settings,
    createSfLead: r.create_sf_lead,
    leadMode: r.lead_mode,
    questionMappings: r.question_mappings,
    partnerExtras: r.has_settings
      ? {
          logSkippedConverted: r.log_skipped_converted === true,
          partnerNotifyLeadCreated: r.partner_notify_lead_created === true,
          partnerDuplicateCheck: r.partner_duplicate_check === true,
        }
      : null,
  };
}

/** The pages a bulk apply with this target would change. Read-only. */
export async function previewSfSettingsBulk(actor: Actor, rawTarget: SfBulkTarget): Promise<SfBulkPreview> {
  const target = sfBulkTargetSchema.parse(rawTarget);
  return withUser(actor.id, async (tx) => {
    await assertAdmin(tx);
    const { rows, unmatched } = await resolveBulkTarget(tx, target);
    return {
      pages: rows.filter((r) => !r.inherits).map(toBulkPage),
      inheriting: rows.filter((r) => r.inherits).map((r) => ({ eventTypeId: r.id, name: r.name, language: r.language, path: r.path })),
      unmatched,
    };
  });
}

export type SfBulkApplyInput = {
  target: SfBulkTarget;
  /** The settings to apply. Same fields and validation as saveSfSettings; overrideParent is ignored. */
  template: SfSettingsInput;
  /** Overwrite pages that already have settings. Without it they are kept as they are. */
  replaceExisting: boolean;
  /** The pages the admin confirmed in the preview. Only these are changed. */
  eventTypeIds: string[];
};

export type SfBulkApplyResult = {
  created: string[];
  replaced: string[];
  /** Pages that already had settings and were kept (replaceExisting was false). */
  keptExisting: string[];
  /** Confirmed pages that no longer match the target (or now inherit). Not changed. */
  notInTarget: string[];
  /** Replaced pages that kept partner extras of their own (see applySfSettingsBulk). */
  keptPartnerExtras: string[];
};

const bulkApplySchema = z
  .object({
    target: sfBulkTargetSchema,
    template: z.unknown(),
    replaceExisting: z.boolean(),
    eventTypeIds: z.array(z.string().uuid()).min(1).max(SF_BULK_MAX_PAGES),
  })
  .strict();

/** Validates a bulk template like a page save. Question mappings are page-specific and refused. */
function normalizeBulkTemplate(raw: SfSettingsInput) {
  // Inheritance is never changed by a bulk apply.
  const input = normalizeInput({ ...raw, overrideParent: undefined });
  const question = Object.keys(input.fieldMapping).find((source) => source.startsWith("q:"));
  if (question) {
    throw new SfSettingsValidationError(
      `fieldMapping: ${question} is a booking question. Questions differ per page, so map them in each page's own settings.`,
    );
  }
  return input;
}

/**
 * Field mapping for a page whose settings a bulk apply replaces. The template cannot carry
 * booking-question mappings, so the page's own question mappings are kept. A question mapping
 * wins over a template mapping to the same Lead field, because the question is specific to the
 * page. A question mapping to a field the template sets as a static value is dropped, because
 * the static value would overwrite it.
 */
export function mergeQuestionMappings(
  template: Record<string, string>,
  staticFields: string[],
  existing: Record<string, string> | null | undefined,
): Record<string, string> {
  const staticSet = new Set(staticFields.map((f) => f.toLowerCase()));
  const questions = Object.entries(existing ?? {}).filter(
    ([source, field]) => source.startsWith("q:") && typeof field === "string" && !staticSet.has(field.toLowerCase()),
  );
  const questionFields = new Set(questions.map(([, field]) => field.toLowerCase()));
  const merged: Record<string, string> = {};
  for (const [source, field] of Object.entries(template)) if (!questionFields.has(field.toLowerCase())) merged[source] = field;
  for (const [source, field] of questions) merged[source] = field;
  return merged;
}

/** A settings view for a page that uses its own row (not an inheriting variant). */
function ownSettingsView(et: Pick<BulkPageRow, "id" | "parent_event_type_id" | "overrides">, row: SfSettingsRow | null): SfSettingsView {
  const dto = toDto(row);
  return {
    eventTypeId: et.id,
    parentEventTypeId: et.parent_event_type_id,
    isVariant: et.parent_event_type_id !== null,
    overridesParent: et.overrides.includes(SF_SETTINGS_OVERRIDE_KEY),
    own: dto,
    parent: null,
    effective: dto,
    provenance: row ? "own" : "none",
  };
}

/**
 * Applies one settings template to many pages in one transaction. The target is resolved
 * again and intersected with the pages the admin confirmed, so a page that stopped matching
 * after the preview is left alone. Pages with settings are kept unless replaceExisting is
 * set; a replace keeps the page's booking-question mappings (mergeQuestionMappings) and, like
 * them, its page-specific partner extras unless the template turns them on: the Skipped
 * Converted log is kept unless the template turns it on, and the partner emails (both
 * switches and the recipients, as one group) are kept unless the template turns either email
 * on. A kept log still needs the ISO outside create mode, so a template without an ISO that
 * would leave such a page without one is refused. Each
 * changed page is audited like a single save (sf_settings.update with the changed fields,
 * sf_settings.toggle when lead creation turns on or off), and the run as a whole as
 * sf_settings.bulk_apply with the page ids.
 */
export async function applySfSettingsBulk(actor: Actor, raw: SfBulkApplyInput): Promise<SfBulkApplyResult> {
  const parsed = bulkApplySchema.parse(raw);
  const input = normalizeBulkTemplate(raw.template);
  const { target, replaceExisting } = parsed;
  return withUser(actor.id, async (tx) => {
    await assertAdmin(tx);
    const { rows } = await resolveBulkTarget(tx, target);
    const confirmed = new Set(parsed.eventTypeIds);
    const pages = rows.filter((r) => !r.inherits && confirmed.has(r.id));
    const pageIds = pages.map((p) => p.id);
    const inTarget = new Set(pageIds);
    const notInTarget = [...confirmed].filter((id) => !inTarget.has(id));

    // Lock the existing rows so the audit snapshots match what is overwritten.
    const existing = pageIds.length
      ? await tx<SfSettingsRow[]>`
          select ${tx(SF_SETTINGS_COLUMNS as unknown as string[])} from app.event_type_sf_settings
          where event_type_id = any(${pageIds}::uuid[])
          for update
        `
      : [];
    const before = new Map(existing.map((r) => [r.event_type_id, r]));
    const createIds = pageIds.filter((id) => !before.has(id));
    const replaceIds = replaceExisting ? pageIds.filter((id) => before.has(id)) : [];
    const keptExisting: string[] = replaceExisting ? [] : pageIds.filter((id) => before.has(id));

    const leadMode = input.leadMode ?? null;
    // Partner extras are page-specific: a replace keeps the page's own unless the template turns them on.
    const templateEmails = input.partnerNotifyLeadCreated || input.partnerDuplicateCheck;
    const keepsLog = (r: SfSettingsRow) => !input.logSkippedConverted && r.log_skipped_converted;
    const keepsEmails = (r: SfSettingsRow) => !templateEmails && (r.partner_notify_lead_created || r.partner_duplicate_check);
    const keptPartnerExtras = replaceIds.filter((id) => keepsLog(before.get(id)!) || keepsEmails(before.get(id)!));
    if (!input.staticValues[ISO_FIELD]) {
      const needIso = replaceIds.filter((id) => keepsLog(before.get(id)!) && (input.leadMode ?? before.get(id)!.lead_mode) !== "create");
      if (needIso.length) {
        const paths = pages.filter((p) => needIso.includes(p.id)).map((p) => p.path);
        throw new SfSettingsValidationError(
          `isoAccountId: ${paths.join(", ")} log${needIso.length === 1 ? "s" : ""} Skipped Converted Leads, which needs the Lead source (ISO). Set the ISO in these settings, or turn the log off on ${needIso.length === 1 ? "that page" : "those pages"} first.`,
        );
      }
    }
    const created = createIds.length
      ? await tx<{ event_type_id: string }[]>`
          insert into app.event_type_sf_settings
            (event_type_id, create_sf_lead, lead_mode, field_mapping, static_values, campaign_id, owner_mode, owner_fixed_id,
             create_task, create_note, set_meeting_booked_fields,
             log_skipped_converted, partner_notify_lead_created, partner_duplicate_check,
             partner_email_to, partner_email_bcc, partner_email_reply_to, sync_owner_on_host_change, updated_by)
          select x.id, ${input.createSfLead}::boolean,
                 coalesce(${leadMode}::app.sf_lead_mode, ${DEFAULT_SF_LEAD_MODE}::app.sf_lead_mode),
                 ${tx.json(input.fieldMapping)}, ${tx.json(input.staticValues as never)}, ${input.campaignId}::text,
                 ${input.ownerMode}::app.sf_owner_mode, ${input.ownerFixedId}::text,
                 ${input.createTask}::boolean, ${input.createNote}::boolean, ${input.setMeetingBookedFields}::boolean,
                 ${input.logSkippedConverted}::boolean, ${input.partnerNotifyLeadCreated}::boolean, ${input.partnerDuplicateCheck}::boolean,
                 ${input.partnerEmailTo}::text[], ${input.partnerEmailBcc}::text[], ${input.partnerEmailReplyTo}::text,
                 coalesce(${input.syncOwnerOnHostChange}::boolean, false), ${actor.id}::uuid
          from unnest(${createIds}::uuid[]) as x(id)
          on conflict (event_type_id) do nothing
          returning event_type_id
        `
      : [];
    // A row created by someone else since the lock counts as existing settings: it is kept.
    const createdIds = created.map((r) => r.event_type_id);
    const createdSet = new Set(createdIds);
    for (const id of createIds) if (!createdSet.has(id)) keptExisting.push(id);

    const replaced = replaceIds.length
      ? await tx<{ event_type_id: string }[]>`
          update app.event_type_sf_settings s set
            create_sf_lead = ${input.createSfLead}::boolean,
            lead_mode = coalesce(${leadMode}::app.sf_lead_mode, s.lead_mode),
            field_mapping = x.field_mapping,
            static_values = ${tx.json(input.staticValues as never)},
            campaign_id = ${input.campaignId}::text,
            owner_mode = ${input.ownerMode}::app.sf_owner_mode,
            owner_fixed_id = ${input.ownerFixedId}::text,
            create_task = ${input.createTask}::boolean,
            create_note = ${input.createNote}::boolean,
            set_meeting_booked_fields = ${input.setMeetingBookedFields}::boolean,
            log_skipped_converted = ${input.logSkippedConverted}::boolean or s.log_skipped_converted,
            partner_notify_lead_created = case when ${templateEmails}::boolean then ${input.partnerNotifyLeadCreated}::boolean else s.partner_notify_lead_created end,
            partner_duplicate_check = case when ${templateEmails}::boolean then ${input.partnerDuplicateCheck}::boolean else s.partner_duplicate_check end,
            partner_email_to = case when ${templateEmails}::boolean then ${input.partnerEmailTo}::text[] else s.partner_email_to end,
            partner_email_bcc = case when ${templateEmails}::boolean then ${input.partnerEmailBcc}::text[] else s.partner_email_bcc end,
            partner_email_reply_to = case when ${templateEmails}::boolean then ${input.partnerEmailReplyTo}::text else s.partner_email_reply_to end,
            sync_owner_on_host_change = coalesce(${input.syncOwnerOnHostChange}::boolean, s.sync_owner_on_host_change),
            updated_by = ${actor.id}::uuid
          from jsonb_to_recordset(${tx.json(
            replaceIds.map((id) => ({
              id,
              field_mapping: mergeQuestionMappings(input.fieldMapping, Object.keys(input.staticValues), before.get(id)?.field_mapping),
            })),
          )}) as x(id uuid, field_mapping jsonb)
          where s.event_type_id = x.id
          returning s.event_type_id
        `
      : [];
    const replacedIds = replaced.map((r) => r.event_type_id);

    const changedIds = [...createdIds, ...replacedIds];
    const after = changedIds.length
      ? await tx<SfSettingsRow[]>`
          select ${tx(SF_SETTINGS_COLUMNS as unknown as string[])} from app.event_type_sf_settings
          where event_type_id = any(${changedIds}::uuid[])
        `
      : [];
    const afterById = new Map(after.map((r) => [r.event_type_id, r]));
    const pageById = new Map(pages.map((p) => [p.id, p]));

    // Same entries as saveSfSettings, one page at a time. The inserts are pipelined.
    await Promise.all(
      changedIds.map(async (id) => {
        const page = pageById.get(id)!;
        const b = ownSettingsView(page, before.get(id) ?? null);
        const a = ownSettingsView(page, afterById.get(id) ?? null);
        await writeSettingsAuditDiff(tx, actor.id, id, b, a);
        const wasOn = b.effective?.createSfLead ?? false;
        const isOn = a.effective?.createSfLead ?? false;
        if (wasOn !== isOn) {
          await writeAudit(tx, {
            actorUserId: actor.id,
            action: "sf_settings.toggle",
            entityType: "event_type_sf_settings",
            entityId: id,
            before: { createSfLead: wasOn },
            after: { createSfLead: isOn },
          });
        }
      }),
    );

    if (changedIds.length) {
      const { [ISO_FIELD]: iso, ...staticValues } = input.staticValues;
      await writeAudit(tx, {
        actorUserId: actor.id,
        action: "sf_settings.bulk_apply",
        entityType: "event_type_sf_settings",
        entityId: null,
        after: {
          target: target.kind === "list" ? { kind: "list", entries: target.pages.length } : target,
          replaceExisting,
          template: maskPartnerAddresses({
            createSfLead: input.createSfLead,
            leadMode: input.leadMode ?? null,
            isoAccountId: typeof iso === "string" ? iso : null,
            fieldMapping: input.fieldMapping,
            staticValues,
            campaignId: input.campaignId,
            ownerMode: input.ownerMode,
            ownerFixedId: input.ownerFixedId,
            createTask: input.createTask,
            createNote: input.createNote,
            setMeetingBookedFields: input.setMeetingBookedFields,
            logSkippedConverted: input.logSkippedConverted,
            partnerNotifyLeadCreated: input.partnerNotifyLeadCreated,
            partnerDuplicateCheck: input.partnerDuplicateCheck,
            partnerEmailTo: input.partnerEmailTo,
            partnerEmailBcc: input.partnerEmailBcc,
            partnerEmailReplyTo: input.partnerEmailReplyTo,
            syncOwnerOnHostChange: input.syncOwnerOnHostChange,
          }),
          created: createdIds,
          replaced: replacedIds,
          keptExisting,
          notInTarget,
          keptPartnerExtras: keptPartnerExtras.filter((id) => replacedIds.includes(id)),
        },
      });
    }
    return {
      created: createdIds,
      replaced: replacedIds,
      keptExisting,
      notInTarget,
      keptPartnerExtras: keptPartnerExtras.filter((id) => replacedIds.includes(id)),
    };
  });
}

// ---------------------------------------------------------------------------
// Outbox
// ---------------------------------------------------------------------------

export type SfLeadJobAttempt = {
  attemptNo: number;
  responseCode: number | null;
  error: string | null;
  durationMs: number | null;
  requestSummary: Record<string, unknown> | null;
  createdAt: string;
};

export type SfLeadJobView = {
  id: string;
  bookingId: string | null;
  eventTypeId: string | null;
  status: string;
  attempts: number;
  maxAttempts: number;
  runAt: string;
  lastError: string | null;
  result: Record<string, unknown> | null;
  sfLeadId: string | null;
  sfLeadStatus: string | null;
  createdAt: string;
  updatedAt: string;
  attemptLog: SfLeadJobAttempt[];
};

export const sfLeadJobFiltersSchema = z
  .object({
    status: z.array(z.enum(["pending", "running", "succeeded", "failed", "dead"])).optional(),
    sfLeadStatus: z.array(z.enum(["pending", "created", "updated", "duplicate", "failed", "skipped"])).optional(),
    eventTypeId: z.string().uuid().optional(),
    bookingId: z.string().uuid().optional(),
    limit: z.number().int().min(1).max(200).default(50),
    offset: z.number().int().min(0).default(0),
  })
  .strict();
export type SfLeadJobFilters = z.input<typeof sfLeadJobFiltersSchema>;

type JobViewRow = {
  id: string;
  booking_id: string | null;
  event_type_id: string | null;
  status: string;
  attempts: number;
  max_attempts: number;
  run_at: Date;
  last_error: string | null;
  result: Record<string, unknown> | null;
  sf_lead_id: string | null;
  sf_lead_status: string | null;
  created_at: Date;
  updated_at: Date;
};

export async function listSfLeadJobs(actor: Actor, filters: SfLeadJobFilters = {}): Promise<SfLeadJobView[]> {
  const f = sfLeadJobFiltersSchema.parse(filters);
  return withUser(actor.id, async (tx) => {
    await assertAdmin(tx);
    const rows = await tx<JobViewRow[]>`
      select id, booking_id, event_type_id, status, attempts, max_attempts, run_at, last_error, result,
             sf_lead_id, sf_lead_status, created_at, updated_at
      from app.sf_lead_jobs
      where true
        ${f.status ? tx`and status::text = any(${f.status})` : tx``}
        ${f.sfLeadStatus ? tx`and sf_lead_status = any(${f.sfLeadStatus})` : tx``}
        ${f.eventTypeId ? tx`and event_type_id = ${f.eventTypeId}` : tx``}
        ${f.bookingId ? tx`and booking_id = ${f.bookingId}` : tx``}
      order by created_at desc, id
      limit ${f.limit} offset ${f.offset}
    `;
    const ids = rows.map((r) => r.id);
    const attempts = ids.length
      ? await tx<{ job_id: string; attempt_no: number; response_code: number | null; error: string | null; duration_ms: number | null; request_summary: Record<string, unknown> | null; created_at: Date }[]>`
          select job_id, attempt_no, response_code, error, duration_ms, request_summary, created_at
          from app.job_attempts where job_id = any(${ids}::uuid[])
          order by attempt_no, created_at
        `
      : [];
    return rows.map((r) => ({
      id: r.id,
      bookingId: r.booking_id,
      eventTypeId: r.event_type_id,
      status: r.status,
      attempts: r.attempts,
      maxAttempts: r.max_attempts,
      runAt: r.run_at.toISOString(),
      lastError: r.last_error,
      result: r.result,
      sfLeadId: r.sf_lead_id,
      sfLeadStatus: r.sf_lead_status,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
      attemptLog: attempts
        .filter((a) => a.job_id === r.id)
        .map((a) => ({
          attemptNo: a.attempt_no,
          responseCode: a.response_code,
          error: a.error,
          durationMs: a.duration_ms,
          requestSummary: a.request_summary,
          createdAt: a.created_at.toISOString(),
        })),
    }));
  });
}

// ---------------------------------------------------------------------------
// Salesforce lane jobs (spec section 7): every kind, through app.sf_jobs
// ---------------------------------------------------------------------------

export type SfJobView = SfLeadJobView & {
  kind: SalesforceJobKind;
  /** sf_lead_owner_sync: "swap" or "resync"; null for the other kinds. */
  trigger: string | null;
};

export const sfJobFiltersSchema = z
  .object({
    kind: z.array(z.enum(SALESFORCE_JOB_KINDS)).optional(),
    status: z.array(z.enum(["pending", "running", "succeeded", "failed", "dead"])).optional(),
    eventTypeId: z.string().uuid().optional(),
    bookingId: z.string().uuid().optional(),
    limit: z.number().int().min(1).max(200).default(50),
    offset: z.number().int().min(0).default(0),
  })
  .strict();
export type SfJobFilters = z.input<typeof sfJobFiltersSchema>;

type AttemptRow = {
  job_id: string;
  attempt_no: number;
  response_code: number | null;
  error: string | null;
  duration_ms: number | null;
  request_summary: Record<string, unknown> | null;
  created_at: Date;
};

/**
 * Jobs of the Salesforce lane kinds, newest first, with their attempt history. app.sf_jobs is a
 * security-invoker view over app.jobs, so only admins read rows.
 */
export async function listSfJobs(actor: Actor, filters: SfJobFilters = {}): Promise<SfJobView[]> {
  const f = sfJobFiltersSchema.parse(filters);
  return withUser(actor.id, async (tx) => {
    await assertAdmin(tx);
    const rows = await tx<(JobViewRow & { kind: SalesforceJobKind; trigger: string | null })[]>`
      select id, kind, booking_id, event_type_id, status::text as status, attempts, max_attempts, run_at, last_error, result,
             sf_lead_id, sf_lead_status, created_at, updated_at,
             case when kind = 'sf_lead_owner_sync' then payload ->> 'trigger' end as trigger
      from app.sf_jobs
      where true
        ${f.kind ? tx`and kind = any(${f.kind})` : tx``}
        ${f.status ? tx`and status::text = any(${f.status})` : tx``}
        ${f.eventTypeId ? tx`and event_type_id = ${f.eventTypeId}` : tx``}
        ${f.bookingId ? tx`and booking_id = ${f.bookingId}` : tx``}
      order by created_at desc, id
      limit ${f.limit} offset ${f.offset}
    `;
    const ids = rows.map((r) => r.id);
    const attempts = ids.length
      ? await tx<AttemptRow[]>`
          select job_id, attempt_no, response_code, error, duration_ms, request_summary, created_at
          from app.job_attempts where job_id = any(${ids}::uuid[])
          order by attempt_no, created_at
        `
      : [];
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      trigger: r.trigger,
      bookingId: r.booking_id,
      eventTypeId: r.event_type_id,
      status: r.status,
      attempts: r.attempts,
      maxAttempts: r.max_attempts,
      runAt: r.run_at.toISOString(),
      lastError: r.last_error,
      result: r.result,
      sfLeadId: r.sf_lead_id,
      sfLeadStatus: r.sf_lead_status,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
      attemptLog: attempts
        .filter((a) => a.job_id === r.id)
        .map((a) => ({
          attemptNo: a.attempt_no,
          responseCode: a.response_code,
          error: a.error,
          durationMs: a.duration_ms,
          requestSummary: a.request_summary,
          createdAt: a.created_at.toISOString(),
        })),
    }));
  });
}

/** The kind of a Salesforce lane job, or null when the admin cannot see such a job. */
export async function sfJobKindOf(actor: Actor, jobId: string): Promise<SalesforceJobKind | null> {
  if (!z.uuid().safeParse(jobId).success) return null;
  return withUser(actor.id, async (tx) => {
    await assertAdmin(tx);
    const [j] = await tx<{ kind: SalesforceJobKind }[]>`select kind from app.sf_jobs where id = ${jobId}`;
    return j?.kind ?? null;
  });
}

/** Days counted by "Salesforce owner changes not applied" (spec 3.3). */
export const OWNER_NOT_APPLIED_DAYS = 7;

export type OwnerChangesNotApplied = { total: number; byReason: { reason: string; count: number }[] };

/**
 * Owner sync jobs of the last OWNER_NOT_APPLIED_DAYS that n8n answered with a known skip
 * (owner not found or ambiguous, changed elsewhere, converted, deleted or merged Lead, parking
 * owner, hot lead), most frequent first. Run-time skips before n8n (switch, page setting,
 * superseded) are not counted. `db`: an admin's transaction (jobs are admin-only).
 */
export async function ownerChangesNotApplied(db: Db): Promise<OwnerChangesNotApplied> {
  const rows = await db<{ reason: string; count: number }[]>`
    select result ->> 'reason' as reason, count(*)::int as count
    from app.jobs
    where kind = 'sf_lead_owner_sync' and status = 'succeeded'
      and result ->> 'status' = 'skipped'
      and result ->> 'reason' = any(${[...CHANGE_OWNER_SKIP_REASONS]}::text[])
      and updated_at > now() - make_interval(days => ${OWNER_NOT_APPLIED_DAYS})
    group by 1
    order by 2 desc, 1
  `;
  return { total: rows.reduce((n, r) => n + r.count, 0), byReason: rows };
}

export type SfJobKindCounts = { kind: SalesforceJobKind; dead: number; failed: number; waiting: number };

/** Dead, failed (retrying) and waiting (pending or running) jobs per lane kind, and the owner changes not applied. */
export async function sfJobCounts(actor: Actor): Promise<{ byKind: SfJobKindCounts[]; ownerNotApplied: OwnerChangesNotApplied }> {
  return withUser(actor.id, async (tx) => {
    await assertAdmin(tx);
    const rows = await tx<SfJobKindCounts[]>`
      select kind,
             count(*) filter (where status = 'dead')::int as dead,
             count(*) filter (where status = 'failed')::int as failed,
             count(*) filter (where status in ('pending', 'running'))::int as waiting
      from app.sf_jobs
      where status in ('dead', 'failed', 'pending', 'running')
      group by kind
    `;
    const byKind = new Map(rows.map((r) => [r.kind, r]));
    return {
      byKind: SALESFORCE_JOB_KINDS.map((kind) => {
        const r = byKind.get(kind);
        return { kind, dead: r?.dead ?? 0, failed: r?.failed ?? 0, waiting: r?.waiting ?? 0 };
      }),
      ownerNotApplied: await ownerChangesNotApplied(tx),
    };
  });
}

type RetriedJobRow = {
  id: string;
  booking_id: string | null;
  status: string;
  attempts: number;
  max_attempts: number;
  prev_status: string;
  prev_max_attempts: number;
  prev_last_error: string | null;
};

/** Re-queues one job through app.retry_sf_lead_job(), which also checks the admin role. */
async function retryJobRow(tx: Tx, jobId: string): Promise<RetriedJobRow> {
  const [row] = await tx<RetriedJobRow[]>`select * from app.retry_sf_lead_job(${jobId}, ${sfLeadMaxAttempts()})`;
  return row;
}

function auditJobRetry(tx: Tx, actor: Actor, row: RetriedJobRow): Promise<void> {
  return writeAudit(tx, {
    actorUserId: actor.id,
    action: "sf_lead_job.retry",
    entityType: "job",
    entityId: row.id,
    before: { status: row.prev_status, maxAttempts: row.prev_max_attempts, lastError: row.prev_last_error },
    after: { status: row.status, attempts: row.attempts, maxAttempts: row.max_attempts, bookingId: row.booking_id },
  });
}

/**
 * Re-queues a dead or failed lead job to run now. The attempt counter and history are kept;
 * the ceiling becomes attempts + the retry budget (sfLeadMaxAttempts) so the job gets a full
 * new budget and starts the retry schedule again.
 */
export async function retrySfLeadJob(
  actor: Actor,
  jobId: string,
): Promise<{ id: string; status: string; attempts: number; maxAttempts: number }> {
  z.string().uuid().parse(jobId);
  return withUser(actor.id, async (tx) => {
    await assertAdmin(tx);
    let row;
    try {
      row = await retryJobRow(tx, jobId);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "42501") throw new ForbiddenError();
      if (code === "P0002") throw new NotFoundError("Job not found");
      throw err;
    }
    await auditJobRetry(tx, actor, row);
    return { id: row.id, status: row.status, attempts: row.attempts, maxAttempts: row.max_attempts };
  });
}

/** Most jobs one bulk re-queue handles; run it again for the rest. */
export const SF_REQUEUE_LIMIT = 500;

/**
 * Seconds between the run times of jobs re-queued together. The worker claims outbox jobs in
 * run_at order, so a few hundred lead jobs due at once would hold up the confirmation emails
 * and calendar writes of new bookings until they had all been sent.
 */
export const SF_REQUEUE_SPACING_SECONDS = 10;

export type SfRequeueResult = {
  requeued: { id: string; bookingId: string | null }[];
  /** Jobs left alone: rescheduled (retry the new booking's job instead), or no longer failed or dead. */
  skipped: { id: string; reason: "rescheduled" | "not_retryable" }[];
  /** More failed or dead jobs remain beyond SF_REQUEUE_LIMIT. */
  more: boolean;
};

/**
 * Re-queues every failed or dead lead job, or those of one booking, with the same rules as
 * retrySfLeadJob: each job gets a full new retry budget. The first job runs now and the others
 * follow SF_REQUEUE_SPACING_SECONDS apart, oldest first. A job whose booking was rescheduled
 * to a booking with its own lead job is skipped, as the single retry refuses it. Runs in one
 * transaction; each job is audited as sf_lead_job.retry, and the run as a whole as
 * sf_lead_job.retry_bulk.
 */
export async function requeueSfLeadJobs(actor: Actor, opts: { bookingId?: string } = {}): Promise<SfRequeueResult> {
  const { bookingId } = z.object({ bookingId: z.string().uuid().optional() }).strict().parse(opts);
  return withUser(actor.id, async (tx) => {
    await assertAdmin(tx);
    const jobs = await tx<{ id: string }[]>`
      select id from app.sf_lead_jobs
      where status in ('failed', 'dead')
        ${bookingId ? tx`and booking_id = ${bookingId}` : tx``}
      order by created_at, id
      limit ${SF_REQUEUE_LIMIT + 1}
    `;
    const more = jobs.length > SF_REQUEUE_LIMIT;
    const rows: RetriedJobRow[] = [];
    const skipped: SfRequeueResult["skipped"] = [];
    for (const job of jobs.slice(0, SF_REQUEUE_LIMIT)) {
      try {
        // One savepoint per job, so a refused job does not abort the others.
        rows.push(await tx.savepoint((sp) => retryJobRow(sp, job.id)));
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === "BTC01") skipped.push({ id: job.id, reason: "rescheduled" });
        // The job finished or changed state since it was listed.
        else if (code === "55000" || code === "P0002") skipped.push({ id: job.id, reason: "not_retryable" });
        else if (code === "42501") throw new ForbiddenError();
        else throw err;
      }
    }
    if (rows.length > 1) {
      await tx`
        update app.jobs j set run_at = now() + make_interval(secs => (x.n - 1) * ${SF_REQUEUE_SPACING_SECONDS})
        from unnest(${rows.map((r) => r.id)}::uuid[]) with ordinality as x(id, n)
        where j.id = x.id
      `;
    }
    await Promise.all(rows.map((row) => auditJobRetry(tx, actor, row)));
    if (rows.length || skipped.length) {
      await writeAudit(tx, {
        actorUserId: actor.id,
        action: "sf_lead_job.retry_bulk",
        entityType: "job",
        entityId: null,
        after: { bookingId: bookingId ?? null, requeuedJobIds: rows.map((r) => r.id), skipped, more },
      });
    }
    return { requeued: rows.map((r) => ({ id: r.id, bookingId: r.booking_id })), skipped, more };
  });
}
