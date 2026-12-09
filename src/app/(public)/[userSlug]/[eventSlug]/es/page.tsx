import { SecondSegmentPage, secondSegmentMetadata } from "@/components/public/pages";

export const dynamic = "force-dynamic";

export async function generateMetadata(props: PageProps<"/[userSlug]/[eventSlug]/es">) {
  const { userSlug, eventSlug } = await props.params;
  return secondSegmentMetadata(userSlug, eventSlug, "es");
}

/** Spanish variant of /{person}/{type}, /{team}/{type} or /{team}/{person}. */
export default async function OwnerEventPageEs(props: PageProps<"/[userSlug]/[eventSlug]/es">) {
  const { userSlug, eventSlug } = await props.params;
  return <SecondSegmentPage first={userSlug} second={eventSlug} language="es" searchParams={await props.searchParams} />;
}
