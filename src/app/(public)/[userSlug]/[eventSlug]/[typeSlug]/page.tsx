import { TeamMemberEventPage, eventMetadata } from "@/components/public/pages";

export const dynamic = "force-dynamic";

export async function generateMetadata(props: PageProps<"/[userSlug]/[eventSlug]/[typeSlug]">) {
  const { userSlug, eventSlug, typeSlug } = await props.params;
  return eventMetadata("team", userSlug, typeSlug, "en", eventSlug);
}

/** /{team}/{person}/{type}: a team page booked with that member. */
export default async function TeamMemberEventRoute(props: PageProps<"/[userSlug]/[eventSlug]/[typeSlug]">) {
  const { userSlug, eventSlug, typeSlug } = await props.params;
  return <TeamMemberEventPage teamSlug={userSlug} memberSlug={eventSlug} eventSlug={typeSlug} language="en" />;
}
