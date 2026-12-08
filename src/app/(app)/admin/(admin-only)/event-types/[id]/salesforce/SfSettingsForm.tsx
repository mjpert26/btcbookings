"use client";

import { useState } from "react";
import { ActionForm, useFieldError } from "@/components/ui/Form";
import { controlClass, Fieldset, Input, Textarea } from "@/components/ui/Field";
import { Switch } from "@/components/ui/Switch";
import { SubmitButton } from "@/components/ui/SubmitButton";
import type { FormAction } from "@/lib/form-state";
import { cn } from "@/lib/cn";
import { SF_LEAD_MODE_OPTIONS, type SfLeadMode } from "@/lib/salesforce";

export type SfFormValues = {
  createSfLead: boolean;
  leadMode: SfLeadMode;
  isoAccountId: string;
  campaignId: string;
  ownerMode: "assigned_host" | "fixed" | "assignment_rules";
  ownerFixedId: string;
  fieldMapping: { source: string; field: string }[];
  staticValues: { key: string; value: string }[];
  createTask: boolean;
  createNote: boolean;
  setMeetingBookedFields: boolean;
  logSkippedConverted: boolean;
  partnerNotifyLeadCreated: boolean;
  partnerDuplicateCheck: boolean;
  /** One address per line. */
  partnerEmailTo: string;
  /** Comma-separated. */
  partnerEmailBcc: string;
  partnerEmailReplyTo: string;
  /** "Change the Salesforce Lead owner when the host changes" (spec 3.7). */
  syncOwnerOnHostChange: boolean;
};

type Source = { value: string; label: string };

function RowError({ name }: { name: string }) {
  const err = useFieldError(name);
  return err ? <p className="text-xs font-medium text-danger">{err}</p> : null;
}

function MappingEditor({ initial, sources }: { initial: SfFormValues["fieldMapping"]; sources: Source[] }) {
  const [rows, setRows] = useState(initial);
  return (
    <div className="space-y-2">
      <input type="hidden" name="fieldMapping" value={JSON.stringify(rows)} />
      {rows.length === 0 ? <p className="text-sm text-muted">No fields mapped.</p> : null}
      {rows.map((r, i) => (
        <div key={i} className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_auto_1fr_auto] sm:items-start">
          <div>
            <label htmlFor={`map-src-${i}`} className="sr-only">
              Source for mapping {i + 1}
            </label>
            <select
              id={`map-src-${i}`}
              value={r.source}
              onChange={(e) => setRows(rows.map((x, k) => (k === i ? { ...x, source: e.target.value } : x)))}
              className={controlClass}
            >
              <option value="">Choose a source…</option>
              <optgroup label="Booking data">
                {sources
                  .filter((s) => !s.value.startsWith("q:"))
                  .map((s) => (
                    <option key={s.value} value={s.value}>
                      {s.label}
                    </option>
                  ))}
              </optgroup>
              {sources.some((s) => s.value.startsWith("q:")) ? (
                <optgroup label="Booking questions">
                  {sources
                    .filter((s) => s.value.startsWith("q:"))
                    .map((s) => (
                      <option key={s.value} value={s.value}>
                        {s.label}
                      </option>
                    ))}
                </optgroup>
              ) : null}
            </select>
            <RowError name={`fieldMapping.${i}.source`} />
          </div>
          <span aria-hidden="true" className="hidden pt-2 text-muted sm:block">
            →
          </span>
          <div>
            <label htmlFor={`map-field-${i}`} className="sr-only">
              Lead field API name for mapping {i + 1}
            </label>
            <input
              id={`map-field-${i}`}
              value={r.field}
              placeholder="Lead field, e.g. Company"
              spellCheck={false}
              onChange={(e) => setRows(rows.map((x, k) => (k === i ? { ...x, field: e.target.value } : x)))}
              className={cn(controlClass, "font-mono")}
            />
            <RowError name={`fieldMapping.${i}.field`} />
          </div>
          <button type="button" onClick={() => setRows(rows.filter((_, k) => k !== i))} className="h-10 rounded-md px-2 text-sm text-danger hover:bg-danger/5">
            Remove<span className="sr-only"> mapping {i + 1}</span>
          </button>
        </div>
      ))}
      <button type="button" onClick={() => setRows([...rows, { source: "", field: "" }])} className="rounded-md px-2 py-1 text-sm font-semibold text-primary hover:bg-primary/10">
        + Add mapping
      </button>
    </div>
  );
}

function StaticEditor({ initial }: { initial: SfFormValues["staticValues"] }) {
  const [rows, setRows] = useState(initial);
  return (
    <div className="space-y-2">
      <input type="hidden" name="staticValues" value={JSON.stringify(rows)} />
      {rows.length === 0 ? <p className="text-sm text-muted">No static values.</p> : null}
      {rows.map((r, i) => (
        <div key={i} className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-start">
          <div>
            <label htmlFor={`st-key-${i}`} className="sr-only">
              Lead field for static value {i + 1}
            </label>
            <input id={`st-key-${i}`} value={r.key} placeholder="Lead field, e.g. Status" spellCheck={false} onChange={(e) => setRows(rows.map((x, k) => (k === i ? { ...x, key: e.target.value } : x)))} className={cn(controlClass, "font-mono")} />
            <RowError name={`staticValues.${i}.key`} />
          </div>
          <div>
            <label htmlFor={`st-val-${i}`} className="sr-only">
              Value for static value {i + 1}
            </label>
            <input id={`st-val-${i}`} value={r.value} placeholder="Value" onChange={(e) => setRows(rows.map((x, k) => (k === i ? { ...x, value: e.target.value } : x)))} className={controlClass} />
            <RowError name={`staticValues.${i}.value`} />
          </div>
          <button type="button" onClick={() => setRows(rows.filter((_, k) => k !== i))} className="h-10 rounded-md px-2 text-sm text-danger hover:bg-danger/5">
            Remove<span className="sr-only"> static value {i + 1}</span>
          </button>
        </div>
      ))}
      <button type="button" onClick={() => setRows([...rows, { key: "", value: "" }])} className="rounded-md px-2 py-1 text-sm font-semibold text-primary hover:bg-primary/10">
        + Add static value
      </button>
    </div>
  );
}

export function SfSettingsForm({
  action,
  values,
  sources,
  readOnly = false,
  ownerSyncOn,
}: {
  action: FormAction;
  values: SfFormValues;
  sources: Source[];
  readOnly?: boolean;
  /** SF_LEAD_OWNER_SYNC; false shows that the per-page owner sync setting has no effect yet. */
  ownerSyncOn?: boolean;
}) {
  return (
    <ActionForm action={action} className="space-y-6" aria-label="Salesforce lead settings">
      <SfSettingsFields values={values} sources={sources} readOnly={readOnly} ownerSyncOn={ownerSyncOn} />
      {!readOnly ? <SubmitButton>Save Salesforce settings</SubmitButton> : null}
    </ActionForm>
  );
}

/**
 * The settings fields, without the form. Used by the page form above and by the bulk form
 * (Admin > Lead routing > Apply in bulk), which posts the same field names.
 */
export function SfSettingsFields({
  values,
  sources,
  readOnly = false,
  ownerSyncOn,
}: {
  values: SfFormValues;
  sources: Source[];
  readOnly?: boolean;
  ownerSyncOn?: boolean;
}) {
  const [enabled, setEnabled] = useState(values.createSfLead);
  const [ownerMode, setOwnerMode] = useState(values.ownerMode);
  const [leadMode, setLeadMode] = useState(values.leadMode);
  const creates = leadMode === "create";
  const updateOnly = leadMode === "update_only";
  return (
    <fieldset disabled={readOnly} className="space-y-6">
      <legend className="sr-only">Salesforce lead settings</legend>
      <div className={cn("rounded-brand border-2 p-5", enabled ? "border-primary bg-primary/5" : "border-border bg-surface-alt")}>
        <Switch
          name="createSfLead"
          size="lg"
          label="Send bookings to Salesforce"
          description={
            enabled
              ? "On: each confirmed booking updates or creates a Lead in Salesforce through n8n, as chosen under Lead handling."
              : "Off: bookings are not sent to Salesforce."
          }
          checked={enabled}
          onCheckedChange={setEnabled}
          disabled={readOnly}
        />
      </div>

      <Fieldset
        legend="Lead handling"
        description="The invitee's email decides which Lead is updated. Like the Calendly flow, the update sets Status Working - Contacted, Status Detail Meeting Booked and the meeting time, moves the Lead to the booking's host when the Lead owner below is Assigned host, and adds a Meeting Booked note and task."
        errorKey="leadMode"
      >
        <div className="space-y-2">
          {SF_LEAD_MODE_OPTIONS.map((o) => (
            <label key={o.value} className="flex items-start gap-2.5 text-sm">
              <input type="radio" name="leadMode" value={o.value} checked={leadMode === o.value} onChange={() => setLeadMode(o.value)} className="mt-0.5 size-4 accent-primary" />
              <span>
                <span className="font-medium text-ink">{o.label}</span>
                <span className="block text-xs text-muted">{o.hint}</span>
              </span>
            </label>
          ))}
        </div>
      </Fieldset>

      <Input
        label="Lead source (ISO)"
        name="isoAccountId"
        defaultValue={values.isoAccountId}
        placeholder="0015e00000AbCdEAAV"
        spellCheck={false}
        hint="Salesforce Account Id of the ISO partner that sent the lead. Saved as csbs__ISO__c. This is not the standard LeadSource picklist; set that with a static value if needed."
        wrapperClassName="max-w-lg"
      />

      <Fieldset legend="Field mapping" description="Copy booking data into Lead fields. Use the Lead field API name." errorKey="fieldMapping">
        <MappingEditor initial={values.fieldMapping} sources={sources} />
      </Fieldset>

      <Fieldset legend="Static values" description="Fixed values set on every Lead, for example Status = Open." errorKey="staticValues">
        <StaticEditor initial={values.staticValues} />
      </Fieldset>

      <Input label="Campaign ID (optional)" name="campaignId" defaultValue={values.campaignId} placeholder="7015e000000AbCdAAK" spellCheck={false} wrapperClassName="max-w-lg" />

      <Fieldset legend="Lead owner" errorKey="ownerMode">
        <div className="space-y-2">
          {(
            [
              { value: "assigned_host", label: "Assigned host", hint: "The booking's host becomes the Lead owner." },
              { value: "fixed", label: "A fixed User or Queue", hint: "Every Lead goes to the same owner." },
              { value: "assignment_rules", label: "Let Salesforce assignment rules decide", hint: "Salesforce runs its Lead assignment rules." },
            ] as const
          ).map((o) => (
            <label key={o.value} className="flex items-start gap-2.5 text-sm">
              <input type="radio" name="ownerMode" value={o.value} checked={ownerMode === o.value} onChange={() => setOwnerMode(o.value)} className="mt-0.5 size-4 accent-primary" />
              <span>
                <span className="font-medium text-ink">{o.label}</span>
                <span className="block text-xs text-muted">{o.hint}</span>
              </span>
            </label>
          ))}
        </div>
        {ownerMode === "fixed" ? (
          <Input label="Owner ID" name="ownerFixedId" defaultValue={values.ownerFixedId} required placeholder="005... or 00G..." spellCheck={false} wrapperClassName="max-w-lg" />
        ) : null}
        {/* Only for Assigned host; hidden, nothing is posted and the page saves it as off (spec 3.7). */}
        {ownerMode === "assigned_host" ? (
          <div className="rounded-md border border-border p-3">
            <Switch
              name="syncOwnerOnHostChange"
              label="Change the Salesforce Lead owner when the host changes"
              description="When an admin or team admin changes the host of a meeting on this page, BTC Scheduler makes the new host the owner of the Salesforce Lead."
              defaultChecked={values.syncOwnerOnHostChange}
              disabled={readOnly}
            />
            {ownerSyncOn === false ? (
              <p className="mt-2 pl-14 text-xs text-muted">
                Owner sync is turned off for every page (SF_LEAD_OWNER_SYNC in Admin &gt; Settings), so this setting has no effect until it is turned on.
              </p>
            ) : null}
          </div>
        ) : null}
        <p className="rounded-md bg-surface-alt px-3 py-2 text-xs text-muted">
          &ldquo;Let Salesforce assignment rules decide&rdquo; sends the header <code className="font-mono">Sforce-Auto-Assign: TRUE</code>. The other options send{" "}
          <code className="font-mono">Sforce-Auto-Assign: FALSE</code> so the owner set here is kept.
        </p>
      </Fieldset>

      <Fieldset
        legend="Follow-up in Salesforce"
        description={
          creates
            ? "Optional steps n8n runs after a new Lead is created. They follow the conventions of the existing Meeting Booked writer. All are off by default."
            : "With the selected lead handling, the Meeting Booked writer always sets the Meeting Booked fields and adds the note and task, so the switches below apply only to “Always create a new Lead”."
        }
      >
        <div className="space-y-4">
          <Switch
            name="setMeetingBookedFields"
            label="Set Meeting Booked fields"
            description="Status Working - Contacted, Status Detail Meeting Booked, Meeting Booked and the meeting time are set on the new Lead."
            defaultChecked={values.setMeetingBookedFields}
            disabled={readOnly}
          />
          <Switch
            name="createTask"
            label="Create a Meeting Booked Task"
            description="A Task on the Lead with the meeting start time."
            defaultChecked={values.createTask}
            disabled={readOnly}
          />
          <Switch
            name="createNote"
            label="Create a Meeting Booked note"
            description='A note on the Lead with the time, host and source "BTC Scheduler - <booking page name>".'
            defaultChecked={values.createNote}
            disabled={readOnly}
          />
        </div>
      </Fieldset>

      <Fieldset legend="Partner extras" description="Optional extras for partner (ISO) pages. All are off by default.">
        <div className="space-y-4">
          <div>
            <Switch
              name="logSkippedConverted"
              label="Log skipped converted Leads in Salesforce"
              description="When the invitee only has a converted Lead, the booking is skipped. With this on, n8n also adds a Lead Log Detail row (Outcome Skipped Converted) with this page's Lead source (ISO)."
              defaultChecked={values.logSkippedConverted}
              disabled={readOnly || creates}
            />
            {creates ? <p className="mt-1 pl-14 text-xs text-muted">Not used with Always create a new Lead.</p> : null}
          </div>
          <div>
            {/* Not disabled in update_only: the stored value is posted and requires recipients, so the admin must be able to turn it off. */}
            <Switch
              name="partnerNotifyLeadCreated"
              label="Email the partner when a new Lead is created"
              description="Sends the Meeting Booked email (lead, business, host, date and time in Eastern Time). Not sent when an existing Lead was updated, when the booking was skipped, or for reschedules."
              defaultChecked={values.partnerNotifyLeadCreated}
              disabled={readOnly}
            />
            {updateOnly ? (
              <p className="mt-1 pl-14 text-xs text-muted">Not used with Update the invitee&apos;s Lead only: no Lead is created, so this email is never sent.</p>
            ) : null}
          </div>
          <Switch
            name="partnerDuplicateCheck"
            label="Check for duplicates and email the partner"
            description="Before Salesforce is updated, n8n looks for an open Lead with the invitee's email or phone, then an Opportunity whose contact has that email or phone. The partner gets Lead Not Accepted (Lead note within 3 days; the Lead keeps its owner and ISO), Lead Accepted (older Lead), Opportunity Not Accepted (Opportunity note within 7 days) or Opportunity Accepted (older Opportunity). No email when nothing matches or on reschedules."
            defaultChecked={values.partnerDuplicateCheck}
            disabled={readOnly}
          />
          <Textarea
            label="Partner recipients"
            name="partnerEmailTo"
            errorKey="partnerEmailTo"
            defaultValue={values.partnerEmailTo}
            rows={3}
            spellCheck={false}
            placeholder="partner@example.com"
            hint="Up to 5 addresses, one per line. Required when a partner email is on."
            wrapperClassName="max-w-lg"
          />
          <Input
            label="BCC (optional)"
            name="partnerEmailBcc"
            errorKey="partnerEmailBcc"
            defaultValue={values.partnerEmailBcc}
            spellCheck={false}
            hint="Up to 3 addresses, separated by commas."
            wrapperClassName="max-w-lg"
          />
          <Input
            label="Reply-To (optional)"
            name="partnerEmailReplyTo"
            errorKey="partnerEmailReplyTo"
            type="email"
            defaultValue={values.partnerEmailReplyTo}
            spellCheck={false}
            hint="Replies go here. Leave empty to use the scheduling sender."
            wrapperClassName="max-w-lg"
          />
        </div>
      </Fieldset>
    </fieldset>
  );
}
