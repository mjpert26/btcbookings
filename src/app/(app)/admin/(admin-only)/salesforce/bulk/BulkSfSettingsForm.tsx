"use client";

import { useState } from "react";
import { ActionForm, useFormState } from "@/components/ui/Form";
import { Card, CardBody, CardHeader } from "@/components/ui/Card";
import { Checkbox, Fieldset, Select, Textarea, type SelectOption } from "@/components/ui/Field";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { Badge } from "@/components/ui/Badge";
import { Notice } from "@/components/ui/Toast";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/Table";
import { SF_LEAD_MODE_OPTIONS } from "@/lib/salesforce";
import type { SfBulkPreview } from "@/server/salesforce/admin";
import { bulkSfSettingsAction, type SfBulkActionState } from "../../../_actions/salesforce";
import { SfSettingsFields, type SfFormValues } from "../../event-types/[id]/salesforce/SfSettingsForm";

type TargetKind = "without_settings" | "personal" | "team" | "list";

const TARGETS: { value: TargetKind; label: string; hint: string }[] = [
  { value: "without_settings", label: "Pages without Salesforce settings", hint: "Every page that has no settings yet." },
  { value: "personal", label: "Personal pages", hint: "All personal pages, or those of one owner." },
  { value: "team", label: "Team pages", hint: "All team pages, or those of one team." },
  { value: "list", label: "A list of pages", hint: "Booking page links or event type IDs, one per line." },
];

const LEAD_MODE_SHORT: Record<string, string> = Object.fromEntries(SF_LEAD_MODE_OPTIONS.map((o) => [o.value, o.short]));

/** The page's partner extras as the Lead routing page labels them. The log is not used in create mode. */
function partnerBadges(p: SfBulkPreview["pages"][number]): string[] {
  const x = p.partnerExtras;
  if (!x) return [];
  return [
    x.logSkippedConverted && p.leadMode !== "create" ? "Skip log" : null,
    x.partnerNotifyLeadCreated ? "Partner email" : null,
    x.partnerDuplicateCheck ? "Duplicate check" : null,
  ].filter((b): b is string => b !== null);
}

type Props = { values: SfFormValues; sources: { value: string; label: string }[]; owners: SelectOption[]; teams: SelectOption[] };

export function BulkSfSettingsForm(props: Props) {
  return (
    <ActionForm action={bulkSfSettingsAction} className="space-y-6" aria-label="Salesforce settings in bulk">
      <BulkFields {...props} />
    </ActionForm>
  );
}

function BulkFields({ values, sources, owners, teams }: Props) {
  const { state } = useFormState();
  const preview = (state as SfBulkActionState).preview;
  const [kind, setKind] = useState<TargetKind>("without_settings");
  const [replace, setReplace] = useState(false);
  // A preview stays valid until the page selection changes; then it must be run again.
  const [staleAt, setStaleAt] = useState<number | undefined>(undefined);
  const current = preview && state.ts !== staleAt ? preview : undefined;
  const markStale = () => setStaleAt(state.ts);

  const withSettings = current?.pages.filter((p) => p.hasSettings).length ?? 0;
  const applyCount = current ? current.pages.length - (replace ? 0 : withSettings) : 0;

  return (
    <>
      <Card>
        <CardHeader title="1. Pages" description="Choose the booking pages to update." />
        <CardBody className="space-y-4">
          <Fieldset legend="Which pages" errorKey="target">
            <div className="space-y-2">
              {TARGETS.map((t) => (
                <label key={t.value} className="flex items-start gap-2.5 text-sm">
                  <input
                    type="radio"
                    name="target"
                    value={t.value}
                    checked={kind === t.value}
                    onChange={() => {
                      setKind(t.value);
                      markStale();
                    }}
                    className="mt-0.5 size-4 accent-primary"
                  />
                  <span>
                    <span className="font-medium text-ink">{t.label}</span>
                    <span className="block text-xs text-muted">{t.hint}</span>
                  </span>
                </label>
              ))}
            </div>
          </Fieldset>
          {kind === "personal" ? (
            <Select label="Owner" name="ownerUserId" placeholder="All owners" options={owners} onChange={markStale} wrapperClassName="max-w-lg" />
          ) : null}
          {kind === "team" ? <Select label="Team" name="teamId" placeholder="All teams" options={teams} onChange={markStale} wrapperClassName="max-w-lg" /> : null}
          {kind === "list" ? (
            <Textarea
              label="Pages"
              name="pages"
              rows={6}
              spellCheck={false}
              onChange={markStale}
              placeholder={"https://book.bigthinkcapital.com/t/rgrowth/financing-intro-call-rg\n/jane-doe/consult/es"}
              hint="One per line: a booking page link (the Spanish page ends in /es) or an event type ID."
              className="font-mono"
              wrapperClassName="max-w-2xl"
            />
          ) : null}
          <Checkbox
            name="replaceExisting"
            label="Replace existing settings"
            hint="Off: pages that already have Salesforce settings keep them. On: their settings are replaced with the settings below, except mappings from booking questions, which each page keeps, and partner extras: each page keeps its Skipped Converted log unless it is turned on below, and its partner emails and recipients unless a partner email is turned on below."
            checked={replace}
            onChange={(e) => setReplace(e.target.checked)}
          />
        </CardBody>
      </Card>

      <Card>
        <CardHeader
          title="2. Settings"
          description="The same settings as on a page's own Salesforce settings. Mappings from booking questions differ per page, so set those on each page; replacing settings keeps them."
        />
        <CardBody>
          <SfSettingsFields values={values} sources={sources} />
        </CardBody>
      </Card>

      {current ? <PreviewPanel preview={current} replace={replace} /> : null}

      <div className="flex flex-wrap items-center gap-3">
        <SubmitButton name="intent" value="preview" variant={current ? "secondary" : "primary"} pendingLabel="Working…">
          Preview pages
        </SubmitButton>
        {current ? (
          <>
            <input type="hidden" name="confirmedIds" value={JSON.stringify(current.pages.map((p) => p.eventTypeId))} />
            <SubmitButton name="intent" value="apply" disabled={applyCount === 0} pendingLabel="Applying…">
              Apply to {applyCount} page{applyCount === 1 ? "" : "s"}
            </SubmitButton>
          </>
        ) : (
          <span className="text-sm text-muted">Preview the pages before applying.</span>
        )}
      </div>
    </>
  );
}

function PreviewPanel({ preview, replace }: { preview: SfBulkPreview; replace: boolean }) {
  const without = preview.pages.filter((p) => !p.hasSettings).length;
  const withSettings = preview.pages.length - without;
  return (
    <Card aria-labelledby="bulk-preview-h">
      <CardHeader
        id="bulk-preview-h"
        title={`3. Preview: ${preview.pages.length} page${preview.pages.length === 1 ? "" : "s"}`}
        description={
          `${without} without settings will get these settings. ` +
          (withSettings
            ? replace
              ? `${withSettings} with settings will have them replaced.`
              : `${withSettings} already have settings and keep them (tick Replace existing settings to overwrite).`
            : "")
        }
      />
      <CardBody className="space-y-3">
        {preview.inheriting.length ? (
          <Notice tone="info">
            {preview.inheriting.length} language variant{preview.inheriting.length === 1 ? "" : "s"} inherit their parent&apos;s settings and are not changed:{" "}
            {preview.inheriting.map((v) => v.path).join(", ")}
          </Notice>
        ) : null}
        {preview.unmatched.length ? (
          <Notice tone="warning" title={`${preview.unmatched.length} entr${preview.unmatched.length === 1 ? "y matches" : "ies match"} no page`}>
            <span className="break-all font-mono text-xs">{preview.unmatched.join(", ")}</span>
          </Notice>
        ) : null}
      </CardBody>
      {preview.pages.length ? (
        <Table caption="Pages in this preview">
          <THead>
            <TR>
              <TH>Booking page</TH>
              <TH>Owner</TH>
              <TH>Current settings</TH>
              <TH>Result</TH>
            </TR>
          </THead>
          <TBody>
            {preview.pages.map((p) => (
              <TR key={p.eventTypeId}>
                <TD>
                  <span className="font-semibold text-navy">{p.name}</span> <span className="text-xs text-muted">{p.language.toUpperCase()}</span>
                  {!p.isActive ? (
                    <Badge tone="neutral" className="ml-2">
                      Inactive
                    </Badge>
                  ) : null}
                  <div className="font-mono text-xs text-muted">{p.path}</div>
                </TD>
                <TD>{p.owner}</TD>
                <TD>
                  {p.hasSettings ? (
                    <>
                      {p.createSfLead ? <Badge tone="success">On</Badge> : <Badge>Off</Badge>}{" "}
                      <span className="text-xs text-muted">{p.leadMode ? (LEAD_MODE_SHORT[p.leadMode] ?? p.leadMode) : ""}</span>
                      {partnerBadges(p).length ? (
                        <div className="mt-1 flex flex-wrap gap-1">
                          {partnerBadges(p).map((b) => (
                            <Badge key={b} tone="neutral">
                              {b}
                            </Badge>
                          ))}
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <span className="text-muted">None</span>
                  )}
                </TD>
                <TD>
                  {!p.hasSettings ? <Badge tone="primary">Set</Badge> : replace ? <Badge tone="warning">Replace</Badge> : <Badge>Keep</Badge>}
                  {p.hasSettings && replace && p.questionMappings ? (
                    <div className="text-xs text-muted">
                      Keeps {p.questionMappings} question mapping{p.questionMappings === 1 ? "" : "s"}
                    </div>
                  ) : null}
                  {p.hasSettings && replace && partnerBadges(p).length ? (
                    <div className="text-xs text-muted">Keeps its partner extras unless the settings above turn them on</div>
                  ) : null}
                </TD>
              </TR>
            ))}
          </TBody>
        </Table>
      ) : (
        <CardBody>
          <p className="text-sm text-muted">No pages match this selection.</p>
        </CardBody>
      )}
    </Card>
  );
}
