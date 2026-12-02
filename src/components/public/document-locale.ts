import "server-only";
import { cache } from "react";
import { headers } from "next/headers";
import { getLocale } from "next-intl/server";
import { DEFAULT_LOCALE, isLocale, type Locale } from "@/i18n/locales";
import { documentLocaleSource, REQUEST_URL_HEADER } from "@/lib/page-paths";
import { loadBookingView } from "./booking-view";

/**
 * The language of the requested page, for <html lang> and the root layout's own strings.
 * Reads the path that src/proxy.ts passes in REQUEST_URL_HEADER. Client navigations do not
 * re-render the root layout, so public pages also keep the attribute current (DocumentLang).
 */
export const documentLocale = cache(async function documentLocale(): Promise<Locale> {
  const raw = (await headers()).get(REQUEST_URL_HEADER);
  if (!raw?.startsWith("/")) return DEFAULT_LOCALE;
  let url: URL;
  try {
    url = new URL(raw, "http://localhost");
  } catch {
    return DEFAULT_LOCALE;
  }
  const source = documentLocaleSource(url.pathname, url.searchParams);
  if (source.kind === "url") return source.locale;
  if (source.kind === "visitor") {
    const locale = await getLocale();
    return isLocale(locale) ? locale : DEFAULT_LOCALE;
  }
  if (source.kind === "booking") {
    try {
      return (await loadBookingView(source.token))?.language ?? DEFAULT_LOCALE;
    } catch {
      // The page reports its own loading errors.
      return DEFAULT_LOCALE;
    }
  }
  return DEFAULT_LOCALE;
});
