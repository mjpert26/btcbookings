import { OwnerListingPage, redirectCalendlyAddress } from "@/components/public/pages";

export const dynamic = "force-dynamic";

/** A user's listed event types. Unknown or inactive users, and users who list nothing, get the shared 404. */
export default async function UserPage(props: PageProps<"/[userSlug]">) {
  const { userSlug } = await props.params;
  const searchParams = await props.searchParams;
  await redirectCalendlyAddress(userSlug, [], searchParams);
  return <OwnerListingPage kind="user" ownerSlug={userSlug} lang={searchParams.lang} />;
}
