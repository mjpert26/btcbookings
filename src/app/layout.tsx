import type { Metadata } from "next";
import { Inter, Montserrat } from "next/font/google";
import { getTranslations } from "next-intl/server";
import { brand } from "@/theme/brand";
import { LOCALES, type Locale } from "@/i18n/locales";
import { documentLocale } from "@/components/public/document-locale";
import { SkipLink } from "@/components/public/SkipLink";
import "./globals.css";

const inter = Inter({ variable: "--font-inter", subsets: ["latin"], display: "swap" });
const montserrat = Montserrat({ variable: "--font-montserrat", subsets: ["latin"], weight: ["600", "700", "800"], display: "swap" });

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations({ locale: await documentLocale(), namespace: "common" });
  return {
    title: { default: brand.productName, template: `%s · ${brand.productName}` },
    description: t("metaDescription", { name: brand.name }),
    robots: { index: false, follow: false },
  };
}

/** The skip link label in every language, so it can follow client navigations between languages. */
async function skipLinkLabels(): Promise<Record<Locale, string>> {
  const entries = await Promise.all(
    LOCALES.map(async (locale) => [locale, (await getTranslations({ locale, namespace: "common" }))("skipToContent")] as const),
  );
  return Object.fromEntries(entries) as Record<Locale, string>;
}

export default async function RootLayout({ children }: LayoutProps<"/">) {
  const [locale, skipLabels] = await Promise.all([documentLocale(), skipLinkLabels()]);
  return (
    <html lang={locale} className={`${inter.variable} ${montserrat.variable} h-full antialiased`}>
      <body className="min-h-full flex flex-col">
        <SkipLink labels={skipLabels} locale={locale} />
        {children}
      </body>
    </html>
  );
}
