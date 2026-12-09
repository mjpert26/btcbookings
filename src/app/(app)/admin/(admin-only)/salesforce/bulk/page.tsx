import type { Metadata } from "next";
import { requireAdmin } from "@/server/auth/session";
import { withSessionUser } from "@/server/db/client";
import { SF_SETTINGS_OVERRIDE_KEY } from "@/server/salesforce/settings";
import { PageHeader } from "@/components/ui/PageHeader";
import { Badge } from "@/components/ui/Badge";
import { DEFAULT_SF_LEAD_MODE, SF_BUILTIN_SOURCES } from "@/lib/salesforce";
import { N8nLeadNotice } from "../N8nLeadNotice";
import { BulkSfSettingsForm } from "./BulkSfSettingsForm";

export const metadata: Metadata = { title: "Salesforce settings in bulk" };

/**
 * Applies one set of Salesforce lead settings to many booking pages: choose the settings and
 * the pages, preview the list, then apply. Admin only (the (admin-only) layout redirects
 * managers; the server functions check the role again).
 */
export default async function BulkSfSettingsPage() {
  const user = await requireAdmin();
  const { owners, teams, counts } = await withSessionUser(user, async (tx) => {
    const owners = await tx<{ id: string; name: string; pages: number }[]>`
      select u.id, u.name, count(*)::int as pages
      from app.event_types et join app.users u on u.id = et.owner_user_id
      where et.merged_into_event_type_id is null
      group by u.id, u.name
      order by u.name, u.id
    `;
    const teams = await tx<{ id: string; name: string; pages: number }[]>`
      select t.id, t.name, count(*)::int as pages
      from app.event_types et join app.teams t on t.id = et.team_id
      group by t.id, t.name
      order by t.name, t.id
    `;
    // Pages that use their own settings row (not an inheriting variant) and have none yet.
    const [counts] = await tx<{ total: number; without: number }[]>`
      select count(*)::int as total,
             count(*) filter (
               where s.event_type_id is null
                 and (et.parent_event_type_id is null or ${SF_SETTINGS_OVERRIDE_KEY} = any (et.overrides))
             )::int as without
      from app.event_types et
      left join app.event_type_sf_settings s on s.event_type_id = et.id
    `;
    return { owners, teams, counts };
  });

  return (
    <>
      <PageHeader
        breadcrumbs={[
          { href: "/admin", label: "Admin" },
          { href: "/admin/salesforce/lead-routing", label: "Lead routing" },
        ]}
        title="Apply Salesforce settings in bulk"
        description="Choose the pages and the settings, preview the list, then apply. Pages that already have settings keep them unless you tick Replace existing settings. Language variants that inherit from their parent are not changed."
      />
      <N8nLeadNotice className="mb-6" />
      <div className="mb-4 flex flex-wrap gap-2 text-sm">
        <Badge tone="navy">{counts.total} booking pages</Badge>
        {counts.without ? <Badge tone="warning">{counts.without} without Salesforce settings</Badge> : <Badge tone="success">Every page has settings</Badge>}
      </div>
      <BulkSfSettingsForm
        values={{
          createSfLead: false,
          leadMode: DEFAULT_SF_LEAD_MODE,
          isoAccountId: "",
          campaignId: "",
          ownerMode: "assigned_host",
          ownerFixedId: "",
          fieldMapping: [],
          staticValues: [],
          createTask: false,
          createNote: false,
          setMeetingBookedFields: false,
          logSkippedConverted: false,
          partnerNotifyLeadCreated: false,
          partnerDuplicateCheck: false,
          partnerEmailTo: "",
          partnerEmailBcc: "",
          partnerEmailReplyTo: "",
          syncOwnerOnHostChange: false,
        }}
        sources={SF_BUILTIN_SOURCES.map((s) => ({ value: s.value as string, label: s.label as string }))}
        owners={owners.map((o) => ({ value: o.id, label: `${o.name} (${o.pages})` }))}
        teams={teams.map((t) => ({ value: t.id, label: `${t.name} (${t.pages})` }))}
      />
    </>
  );
}
