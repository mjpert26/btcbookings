import { OwnerListingPage, teamListingMetadata } from "@/components/public/pages";

export const dynamic = "force-dynamic";

export async function generateMetadata(props: PageProps<"/t/[teamSlug]">) {
  const { teamSlug } = await props.params;
  const { lang } = await props.searchParams;
  return teamListingMetadata(teamSlug, lang);
}

/** A team's listed event types. Members are never listed. Teams that list nothing get the shared 404. */
export default async function TeamPage(props: PageProps<"/t/[teamSlug]">) {
  const { teamSlug } = await props.params;
  const { lang } = await props.searchParams;
  return <OwnerListingPage kind="team" ownerSlug={teamSlug} lang={lang} />;
}
