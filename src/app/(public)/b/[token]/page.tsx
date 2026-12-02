import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { BookingPage } from "@/components/public/BookingPage";
import { loadBookingView } from "@/components/public/booking-view";
import { DEFAULT_LOCALE } from "@/i18n/locales";
import { tokenSchema } from "@/server/booking/validation";

export const dynamic = "force-dynamic";

// Token pages are never indexed and never leak the token through the Referer header. The
// title is in the booking's language.
export async function generateMetadata(props: PageProps<"/b/[token]">): Promise<Metadata> {
  const { token } = await props.params;
  const view = tokenSchema.safeParse(token).success ? await loadBookingView(token) : null;
  const t = await getTranslations({ locale: view?.language ?? DEFAULT_LOCALE, namespace: "public" });
  return {
    title: t("bookingTitle"),
    robots: { index: false, follow: false, nocache: true },
    referrer: "no-referrer",
  };
}

export default async function ManageBookingPage(props: PageProps<"/b/[token]">) {
  const { token } = await props.params;
  const sp = await props.searchParams;
  if (!tokenSchema.safeParse(token).success) notFound();
  return <BookingPage token={token} isNew={sp.new === "1"} updated={sp.updated === "1"} />;
}
