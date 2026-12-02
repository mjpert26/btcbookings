import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { PublicNotFound } from "@/components/public/pages";

/** The 404 page is English first with a Spanish section, so its title is English. */
export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations({ locale: "en", namespace: "public" });
  return { title: t("notFoundTitle") };
}

/**
 * Fallback for any URL no route matches. Most visitors who reach it are invitees with a
 * mistyped booking link, so it is the bilingual public page. Employees sign in at /login.
 */
export default function NotFound() {
  return <PublicNotFound />;
}
