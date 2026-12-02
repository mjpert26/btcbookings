import { EventBookingPage, eventMetadata, redirectCalendlyAddress } from "@/components/public/pages";

export const dynamic = "force-dynamic";

export async function generateMetadata(props: PageProps<"/[userSlug]/[eventSlug]">) {
  const { userSlug, eventSlug } = await props.params;
  return eventMetadata("user", userSlug, eventSlug, "en");
}

export default async function UserEventPage(props: PageProps<"/[userSlug]/[eventSlug]">) {
  const { userSlug, eventSlug } = await props.params;
  await redirectCalendlyAddress(userSlug, [eventSlug], await props.searchParams);
  return <EventBookingPage kind="user" ownerSlug={userSlug} eventSlug={eventSlug} language="en" />;
}
