import { TopLevelPage, topLevelMetadata } from "@/components/public/pages";

export const dynamic = "force-dynamic";

export async function generateMetadata(props: PageProps<"/[userSlug]">) {
  const { userSlug } = await props.params;
  const { lang } = await props.searchParams;
  return topLevelMetadata(userSlug, lang);
}

/**
 * /{slug}: a person's or a team's listed meeting types (people and teams share one namespace).
 * Unknown slugs, inactive people and owners that list nothing get the shared 404.
 */
export default async function OwnerPage(props: PageProps<"/[userSlug]">) {
  const { userSlug } = await props.params;
  return <TopLevelPage slug={userSlug} searchParams={await props.searchParams} />;
}
