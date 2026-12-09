import type { Metadata } from "next";
import { withSessionUser } from "@/server/db/client";
import { PageHeader } from "@/components/ui/PageHeader";
import { smsChannelsAvailable } from "@/server/sms/readiness";
import { EventTypeForm } from "../EventTypeForm";
import { createEventTypeAction } from "../_actions";
import { manageableTeams, ownerUserOptions, scheduleOptions } from "../_data";
import { requirePageAdmin } from "../_access";
import { NEW_EVENT_TYPE } from "../_values";

export const metadata: Metadata = { title: "New booking page" };

export default async function NewEventTypePage({ searchParams }: { searchParams: Promise<{ team?: string; owner?: string }> }) {
  const user = await requirePageAdmin();
  const sp = await searchParams;
  const { teams, users, schedules } = await withSessionUser(user, async (tx) => ({
    teams: await manageableTeams(tx),
    users: await ownerUserOptions(tx, user.id),
    schedules: await scheduleOptions(tx, { ownerUserId: user.id, teamId: null }),
  }));
  // "shared" is a meeting type assigned to people afterwards, "user:<id>" another active user, a
  // bare id a team (see readOwner in ../_actions.ts).
  const ownerOptions = [
    { value: "shared", label: "Meeting type (assign people after creating it)" },
    { value: "me", label: `Me (${user.name})` },
    ...users.map((u) => ({ value: `user:${u.id}`, label: `User: ${u.name} (${u.email})` })),
    ...teams.map((t) => ({ value: t.id, label: `Team: ${t.name}` })),
  ];
  const defaultOwner = sp.team && teams.some((t) => t.id === sp.team) ? sp.team : sp.owner === "shared" ? "shared" : "me";
  const smsAvailable = await smsChannelsAvailable();

  return (
    <>
      <PageHeader breadcrumbs={[{ href: "/event-types", label: "Booking pages" }]} title="New booking page" description="Create a booking page people can schedule with." />
      <EventTypeForm
        action={createEventTypeAction}
        values={NEW_EVENT_TYPE}
        mode="create"
        ownerOptions={ownerOptions}
        defaultOwner={defaultOwner}
        isTeam={false}
        schedules={schedules.map((s) => ({ value: s.id, label: s.owner ? `${s.name} (${s.owner})` : s.name }))}
        smsAvailable={smsAvailable}
      />
    </>
  );
}
