import { TeamMemberEventPage, eventMetadata } from "@/components/public/pages";

export const dynamic = "force-dynamic";

export async function generateMetadata(props: PageProps<"/[userSlug]/[eventSlug]/[typeSlug]/es">) {
  const { userSlug, eventSlug, typeSlug } = await props.params;
  return eventMetadata("team", userSlug, typeSlug, "es", eventSlug);
}

/** /{team}/{person}/{type}/es: the Spanish variant of a team page booked with that member. */
export default async function TeamMemberEventRouteEs(props: PageProps<"/[userSlug]/[eventSlug]/[typeSlug]/es">) {
  const { userSlug, eventSlug, typeSlug } = await props.params;
  return <TeamMemberEventPage teamSlug={userSlug} memberSlug={eventSlug} eventSlug={typeSlug} language="es" />;
}
