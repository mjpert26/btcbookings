"use client";

import { useEffect } from "react";
import { DEFAULT_LOCALE, type Locale } from "@/i18n/locales";

/**
 * Keeps <html lang> on the page's language. The root layout sets it for the first page load,
 * but client navigations (for example the language switcher) do not re-render the layout.
 * Pages without this component are English, so the attribute returns to the default when it
 * unmounts.
 */
export function DocumentLang({ locale }: { locale: Locale }) {
  useEffect(() => {
    document.documentElement.lang = locale;
    return () => {
      document.documentElement.lang = DEFAULT_LOCALE;
    };
  }, [locale]);
  return null;
}
