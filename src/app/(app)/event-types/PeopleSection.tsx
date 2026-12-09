import { Badge } from "@/components/ui/Badge";
import { Card } from "@/components/ui/Card";
import { Select } from "@/components/ui/Select";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { ActionForm } from "@/components/ui/Form";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/Table";
import { ActionButton } from "@/components/app/ActionButton";
import { ConfirmAction } from "@/components/app/ConfirmAction";
import { CopyButton } from "@/components/app/CopyButton";
import type { Assignment } from "@/server/event-types/assignments";
import { assignPersonAction, setAssignmentAction, unassignPersonAction } from "./_assignments";

/**
 * People of a shared meeting type: who can be booked for it, each at /{person}/{slug}. Admins add
 * people, turn a person on or off (off: their link shows the not found page) and remove them.
 * The meeting type's settings above apply to everyone.
 */
export function PeopleSection(props: {
  eventTypeId: string;
  slug: string;
  language: string;
  baseUrl: string;
  people: Assignment[];
  candidates: { id: string; name: string; email: string }[];
}) {
  const suffix = props.language === "en" ? "" : `/${props.language}`;
  const on = props.people.filter((p) => p.isActive).length;
  return (
    <Card as="section" id="people" aria-labelledby="people-h" className="mb-8 scroll-mt-24 p-0">
      <div className="flex flex-wrap items-end justify-between gap-3 px-5 pt-5">
        <div>
          <h2 id="people-h" className="text-lg font-semibold text-navy">
            People
          </h2>
          <p className="mt-1 text-sm text-muted">
            {props.people.length
              ? `${props.people.length} assigned, ${on} on. Each person is booked at their own address with their own Outlook availability.`
              : "Nobody is assigned yet. Add the people who take this meeting."}
          </p>
        </div>
        <ActionForm action={assignPersonAction.bind(null, props.eventTypeId)} className="flex flex-wrap items-end gap-2">
          <Select
            label="Add person"
            name="userId"
            placeholder="Choose a person"
            options={props.candidates.map((c) => ({ value: c.id, label: `${c.name} (${c.email})` }))}
            wrapperClassName="min-w-64"
          />
          <SubmitButton size="md" pendingLabel="Adding…">
            Add
          </SubmitButton>
        </ActionForm>
      </div>
      {props.people.length ? (
        <Table caption="People assigned to this meeting type" className="mt-4" stickyActions>
          <THead>
            <TR>
              <TH>Person</TH>
              <TH>Link</TH>
              <TH>Status</TH>
              <TH>
                <span className="sr-only">Actions</span>
              </TH>
            </TR>
          </THead>
          <TBody>
            {props.people.map((p) => {
              const url = `${props.baseUrl}/${p.slug}/${props.slug}${suffix}`;
              return (
                <TR key={p.userId}>
                  <TD>
                    <span className="font-semibold text-navy">{p.name}</span>
                    <span className="block text-xs text-muted">{p.email}</span>
                  </TD>
                  <TD>
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs text-muted">/{p.slug}/{props.slug}{suffix}</span>
                      <CopyButton text={url} label="Copy link" variant="ghost" size="sm" srSuffix={` for ${p.name}`} />
                    </span>
                  </TD>
                  <TD>
                    <span className="flex flex-wrap gap-1">
                      {p.isActive ? <Badge tone="success">On</Badge> : <Badge>Off</Badge>}
                      {!p.userActive ? <Badge tone="warning">Inactive user</Badge> : null}
                      {p.userActive && !p.calendarHealthy ? <Badge tone="warning">Outlook not connected</Badge> : null}
                    </span>
                  </TD>
                  <TD>
                    <span className="flex flex-wrap justify-end gap-2">
                      <ActionButton action={setAssignmentAction.bind(null, props.eventTypeId, p.userId, !p.isActive)} size="sm" variant="secondary">
                        {p.isActive ? "Turn off" : "Turn on"}
                        <span className="sr-only"> for {p.name}</span>
                      </ActionButton>
                      <ConfirmAction
                        action={unassignPersonAction.bind(null, props.eventTypeId, p.userId)}
                        trigger={`Remove ${p.name}`}
                        title={`Remove ${p.name}?`}
                        description="Their link for this meeting type stops working. Their existing bookings are kept."
                        confirmLabel="Remove"
                        triggerSize="sm"
                      />
                    </span>
                  </TD>
                </TR>
              );
            })}
          </TBody>
        </Table>
      ) : (
        <div className="pb-5" />
      )}
    </Card>
  );
}
