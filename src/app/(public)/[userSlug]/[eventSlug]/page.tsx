import { SecondSegmentPage, secondSegmentMetadata } from "@/components/public/pages";

export const dynamic = "force-dynamic";

export async function generateMetadata(props: PageProps<"/[userSlug]/[eventSlug]">) {
  const { userSlug, eventSlug } = await props.params;
  return secondSegmentMetadata(userSlug, eventSlug, "en");
}

/** /{person}/{type}, /{team}/{type} or /{team}/{person}. */
export default async function OwnerEventPage(props: PageProps<"/[userSlug]/[eventSlug]">) {
  const { userSlug, eventSlug } = await props.params;
  return <SecondSegmentPage first={userSlug} second={eventSlug} language="en" searchParams={await props.searchParams} />;
}
