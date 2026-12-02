import Image from "next/image";
import Link from "next/link";
import { NextIntlClientProvider } from "next-intl";
import { getTranslations } from "next-intl/server";
import type { ReactNode } from "react";
import en from "../../../messages/en.json";
import es from "../../../messages/es.json";
import { LOCALE_LABELS, type Locale } from "@/i18n/locales";
import { brand } from "@/theme/brand";
import { accentStyle, headerParts, type PartnerDisplay } from "./branding";
import { DocumentLang } from "./DocumentLang";

const CATALOGS = { en, es } as const;

/** Only the namespaces the public client islands use are sent to the browser. */
export function clientMessages(locale: Locale) {
  const c = CATALOGS[locale];
  return { common: c.common, public: c.public, booking: c.booking, home: c.home };
}

/**
 * Frame for every public page: locale provider, lang attribute, brand header and footer.
 * The variant's language decides the locale (not the browser's). Team pages pass the
 * partner's branding, which adds the partner logo and name to the header, may hide the BTC
 * logo, and replaces the primary color tokens with the partner's accent.
 */
export async function PublicShell(props: {
  locale: Locale;
  children: ReactNode;
  alternates?: { language: Locale; path: string }[];
  partner?: PartnerDisplay | null;
}) {
  const t = await getTranslations({ locale: props.locale, namespace: "public" });
  const tc = await getTranslations({ locale: props.locale, namespace: "common" });
  const header = headerParts(props.partner);
  const btcLogo = (
    <a href={brand.websiteUrl} className="inline-flex shrink-0 items-center" rel="noopener">
      <Image src={brand.logo.light.src} alt={brand.logo.alt} width={120} height={50} priority className={props.partner ? "h-7 w-auto" : "h-9 w-auto"} />
    </a>
  );
  return (
    <NextIntlClientProvider locale={props.locale} messages={clientMessages(props.locale)}>
      <DocumentLang locale={props.locale} />
      <div lang={props.locale} className="relative isolate flex min-h-full flex-1 flex-col overflow-hidden" style={accentStyle(props.partner)}>
        {/* Decorative brand blobs (CSS only, so public pages stay fast on phones). */}
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10 overflow-hidden">
          <div className="btc-blob -left-32 top-24 size-[28rem] bg-sky/40" />
          <div className="btc-blob -right-40 top-[40%] size-[32rem] bg-primary/25 [animation-delay:-6s]" />
          <div className="btc-blob bottom-[-10rem] left-1/3 size-[26rem] bg-[#5cbde6]/30 [animation-delay:-12s]" />
        </div>
        <header className="border-b border-border/70 bg-white/80 backdrop-blur-md">
          <div className="mx-auto flex max-w-5xl items-center justify-between gap-4 px-4 py-3 sm:px-6">
            {header.partnerName ? (
              <div className="flex min-w-0 items-center gap-3">
                {header.partnerLogo ? (
                  // Partner logos are served by /api/public/team-logo with fixed dimensions. The
                  // partner name is always shown next to the logo, so the image is decorative.
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={header.partnerLogo.src}
                    alt=""
                    width={header.partnerLogo.width}
                    height={header.partnerLogo.height}
                    className="shrink-0 object-contain"
                    style={{ width: header.partnerLogo.width, height: header.partnerLogo.height }}
                  />
                ) : null}
                <span className="truncate font-heading text-base font-semibold text-navy sm:text-lg">{header.partnerName}</span>
                {header.btcLogo ? <span className="flex shrink-0 items-center border-l border-border pl-3">{btcLogo}</span> : null}
              </div>
            ) : (
              btcLogo
            )}
            {props.alternates?.length ? (
              <nav aria-label={t("languageSwitcher")} className="flex items-center gap-1 text-sm">
                <span className="rounded-full bg-primary/10 px-3 py-1.5 font-semibold text-primary" aria-current="page">
                  {LOCALE_LABELS[props.locale]}
                </span>
                {props.alternates.map((a) => (
                  <Link
                    key={a.language}
                    href={a.path}
                    hrefLang={a.language}
                    lang={a.language}
                    className="rounded-full px-3 py-1.5 font-medium text-primary hover:bg-surface-alt"
                  >
                    {LOCALE_LABELS[a.language]}
                  </Link>
                ))}
              </nav>
            ) : null}
          </div>
        </header>
        <main id="main" className="mx-auto w-full max-w-5xl flex-1 px-4 py-6 sm:px-6 sm:py-10">
          {props.children}
        </main>
        <footer className="px-4 pb-8 text-center text-xs text-muted">{tc("poweredBy")}</footer>
      </div>
    </NextIntlClientProvider>
  );
}
