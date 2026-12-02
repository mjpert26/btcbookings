"use client";

import { useSyncExternalStore } from "react";
import { DEFAULT_LOCALE, isLocale, type Locale } from "@/i18n/locales";

function subscribe(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });
  return () => observer.disconnect();
}

/**
 * "Skip to content" link in the document language. The root layout renders it once, so the
 * label follows <html lang>, which public pages update on client navigations (DocumentLang).
 */
export function SkipLink({ labels, locale }: { labels: Record<Locale, string>; locale: Locale }) {
  const lang = useSyncExternalStore(subscribe, () => document.documentElement.lang, () => locale);
  return (
    <a
      href="#main"
      className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-white focus:px-4 focus:py-2 focus:text-primary"
    >
      {labels[isLocale(lang) ? lang : DEFAULT_LOCALE]}
    </a>
  );
}
