import AuroraBackground from "@/components/reactbits/AuroraBackground";
import StaggeredText from "@/components/reactbits/StaggeredText";
import { BTC_AURORA_BANNER } from "@/components/reactbits/aurora-presets";
import Link from "next/link";
import { cache } from "react";
import { notFound, permanentRedirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import type { Metadata } from "next";
import { service } from "@/server/db/client";
import { turnstileSiteKey } from "@/server/settings/integrations";
import { isLocale, type Locale } from "@/i18n/locales";
import { calendlySlugTarget, listPublicEventTypes, loadPublicEventType, toPublicEventType } from "@/server/booking/load";
import { slugSchema } from "@/server/booking/validation";
import type { OwnerRef } from "@/server/booking/types";
import { brand } from "@/theme/brand";
import { getPartnerBranding } from "@/server/teams/branding";
import { eventDetails } from "./branding";
import { PublicShell } from "./PublicShell";
import { BookingFlow } from "./BookingFlow";
import { Avatar, Card, IconClock, IconLocation } from "./bits";

/** Server-rendered public pages. Each loads only public-safe data (see server/booking/load). */

function validRef(kind: "user" | "team", slug: string): OwnerRef | null {
  return slugSchema.safeParse(slug).success ? { kind, slug } : null;
}

type SearchParams = Record<string, string | string[] | undefined>;

function queryString(searchParams: SearchParams): string {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(searchParams)) {
    for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) q.append(key, v);
  }
  const s = q.toString();
  return s ? `?${s}` : "";
}

/**
 * Calendly links have the form /{name}-bigthinkcapital[/...] or /{name}bigthinkcapital[/...],
 * and BTC Scheduler user slugs drop the suffix. When no user has the suffixed slug, the address moves permanently to the
 * same path without it, keeping the query string. Returns normally for any other slug.
 */
export async function redirectCalendlyAddress(userSlug: string, rest: string[], searchParams: SearchParams): Promise<void> {
  const target = await calendlySlugTarget(service(), userSlug);
  if (target) permanentRedirect(["", target, ...rest.map(encodeURIComponent)].join("/") + queryString(searchParams));
}

const loadEvent = cache(async function loadEvent(kind: "user" | "team", ownerSlug: string, eventSlug: string, language: Locale) {
  const ref = validRef(kind, ownerSlug);
  if (!ref || !slugSchema.safeParse(eventSlug).success) return null;
  const db = service();
  const loaded = await loadPublicEventType(db, ref, eventSlug, language);
  if (!loaded) return null;
  const windowEnd = new Date(Date.now() + (loaded.resolved.eventType.booking_window_days + 1) * 86_400_000).toISOString();
  const [event, partner] = await Promise.all([
    toPublicEventType(db, loaded),
    loaded.owner.kind === "team" ? getPartnerBranding(loaded.owner.id, db) : Promise.resolve(null),
  ]);
  return { loaded, windowEnd, event, partner };
});

export async function eventMetadata(kind: "user" | "team", ownerSlug: string, eventSlug: string, language: Locale): Promise<Metadata> {
  const found = await loadEvent(kind, ownerSlug, eventSlug, language);
  if (!found) return { title: "404" };
  const who = found.event.host?.name ?? found.partner?.displayName ?? found.event.team?.name ?? "";
  return { title: who ? `${found.event.name} · ${who}` : found.event.name };
}

function listingLanguage(lang: string | string[] | undefined): Locale {
  return typeof lang === "string" && isLocale(lang) ? lang : "en";
}

/** A user's or team's listing, loaded once per request (metadata and page share it). */
const loadListing = cache(async function loadListing(kind: "user" | "team", ownerSlug: string, language: Locale) {
  const ref = validRef(kind, ownerSlug);
  return ref ? listPublicEventTypes(service(), ref, language) : null;
});

/**
 * Title for a team's listing page: the partner display name when set. A team that lists
 * nothing gets the same title as an unknown one.
 */
export async function teamListingMetadata(teamSlug: string, lang?: string | string[]): Promise<Metadata> {
  const listing = await loadListing("team", teamSlug, listingLanguage(lang));
  if (!listing) return { title: "404" };
  const partner = await getPartnerBranding(listing.owner.id);
  return { title: partner?.displayName ?? listing.owner.name };
}

function durationText(durations: number[], minutes: (n: number) => string): string {
  return durations.map(minutes).join(" / ");
}

export async function EventBookingPage(props: { kind: "user" | "team"; ownerSlug: string; eventSlug: string; language: Locale }) {
  const found = await loadEvent(props.kind, props.ownerSlug, props.eventSlug, props.language);
  if (!found) notFound();
  const { event, windowEnd, partner } = found;
  const t = await getTranslations({ locale: event.language, namespace: "public" });
  const siteKey = await turnstileSiteKey();
  const show = eventDetails(partner);

  return (
    <PublicShell locale={event.language} alternates={event.alternates} partner={partner}>
      <Card className="overflow-hidden md:grid md:grid-cols-[18rem_minmax(0,1fr)]">
        <aside className="border-b border-border bg-surface-alt/60 p-5 sm:p-6 md:border-b-0 md:border-r">
          {event.host ? (
            <div className="mb-4 flex items-center gap-3">
              <Avatar name={event.host.name} photoUrl={event.host.photoUrl} size={52} alt={t("hostPhotoAlt", { name: event.host.name })} />
              <p className="text-sm font-medium text-muted">{event.host.name}</p>
            </div>
          ) : event.team ? (
            <p className="mb-3 text-sm font-medium uppercase tracking-wide text-muted">
              {partner?.heading ?? t("teamMeeting", { team: partner?.displayName ?? event.team.name })}
            </p>
          ) : null}
          <h1 className="text-2xl font-bold leading-tight">{event.name}</h1>
          <ul className="mt-4 flex flex-col gap-2 text-sm text-ink">
            {show.duration ? (
              <li className="flex items-center gap-2">
                <IconClock />
                {durationText(event.durations, (n) => t("minutes", { count: n }))}
              </li>
            ) : null}
            <li className="flex items-start gap-2">
              <span className="mt-0.5">
                <IconLocation type={event.locationType} />
              </span>
              <span>
                {t(`location.${event.locationType}`)}
                {event.locationDetail ? <span className="block text-muted">{event.locationDetail}</span> : null}
              </span>
            </li>
          </ul>
          {show.description && event.description ? <p className="mt-4 whitespace-pre-line text-sm leading-relaxed text-muted">{event.description}</p> : null}
          {partner?.intro ? (
            <p className="mt-4 whitespace-pre-line border-t border-border pt-4 text-sm leading-relaxed text-ink">{partner.intro}</p>
          ) : null}
        </aside>
        <div className="p-5 sm:p-6">
          <BookingFlow event={event} windowEnd={windowEnd} turnstileSiteKey={siteKey} />
        </div>
      </Card>
    </PublicShell>
  );
}

/** A user's or team's listed event types. Unknown owners and owners that list nothing get the shared 404. */
export async function OwnerListingPage(props: { kind: "user" | "team"; ownerSlug: string; lang?: string | string[] }) {
  const language = listingLanguage(props.lang);
  const listing = await loadListing(props.kind, props.ownerSlug, language);
  if (!listing) notFound();
  const partner = listing.owner.kind === "team" ? await getPartnerBranding(listing.owner.id) : null;
  const show = eventDetails(partner);
  const t = await getTranslations({ locale: language, namespace: "public" });
  const owner = listing.owner;
  const other: Locale = language === "en" ? "es" : "en";
  const hasOther = listing.languages.includes(other);
  const base = props.kind === "user" ? `/${owner.slug}` : `/t/${owner.slug}`;

  return (
    <PublicShell
      locale={language}
      alternates={hasOther ? [{ language: other, path: other === "en" ? base : `${base}?lang=${other}` }] : []}
      partner={partner}
    >
      <div className="mx-auto max-w-3xl">
        <div className="mb-8 flex flex-col items-center text-center">
          {owner.kind === "user" ? (
            <Avatar name={owner.name} photoUrl={owner.photoUrl} size={80} alt={t("hostPhotoAlt", { name: owner.name })} />
          ) : null}
          <h1 className="mt-3 text-2xl font-bold">{owner.kind === "team" && partner ? (partner.heading ?? partner.displayName) : owner.name}</h1>
          {owner.kind === "team" && (partner?.intro ?? owner.description) ? (
            <p className="mt-2 max-w-xl whitespace-pre-line text-muted">{partner?.intro ?? owner.description}</p>
          ) : null}
          <p className="mt-4 text-sm font-semibold uppercase tracking-wide text-muted">{t("eventsHeading")}</p>
        </div>
        <ul className="grid gap-4 sm:grid-cols-2">
          {listing.events.map((e) => (
            <li key={e.path}>
              <Link
                href={e.path}
                lang={e.language}
                className="group block h-full rounded-brand border border-border border-t-4 border-t-primary bg-white p-5 transition-shadow hover:shadow-md"
              >
                <h2 className="text-lg font-semibold group-hover:text-primary">{e.name}</h2>
                <p className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted">
                  {show.duration ? (
                    <span className="inline-flex items-center gap-1.5">
                      <IconClock />
                      {durationText(e.durations, (n) => t("minutes", { count: n }))}
                    </span>
                  ) : null}
                  <span className="inline-flex items-center gap-1.5">
                    <IconLocation type={e.locationType} />
                    {t(`location.${e.locationType}`)}
                  </span>
                </p>
                {show.description && e.description ? <p className="mt-3 line-clamp-3 text-sm text-ink/80">{e.description}</p> : null}
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </PublicShell>
  );
}

/** Same page for every unknown or inactive address, so nothing can be enumerated. */
export async function PublicNotFound() {
  const t = await getTranslations({ locale: "en", namespace: "public" });
  return (
    <PublicShell locale="en">
      <Card className="mx-auto max-w-lg overflow-hidden p-0 text-center">
        <div className="relative isolate h-40 overflow-hidden bg-gradient-to-br from-[#06223b] via-navy to-primary">
          <div className="absolute inset-0 -z-10">
            <AuroraBackground speed={0.8} {...BTC_AURORA_BANNER} />
          </div>
          <p aria-hidden="true" className="grid h-full place-items-center font-heading text-7xl font-extrabold tracking-tight text-white drop-shadow-lg">
            <StaggeredText text="404" segmentBy="chars" delay={120} />
          </p>
        </div>
        <div className="p-8 pt-6">
        <h1 className="text-2xl font-bold">{t("notFoundTitle")}</h1>
        <p className="mt-2 text-muted">{t("notFoundBody")}</p>
        <div lang="es" className="mt-6 border-t border-border pt-6">
          <p className="text-lg font-semibold text-navy">{t("notFoundAltTitle")}</p>
          <p className="mt-1 text-muted">{t("notFoundAltBody")}</p>
        </div>
        <div className="mt-6 flex flex-wrap justify-center gap-3 border-t border-border pt-6 text-sm">
          <a href={brand.websiteUrl} rel="noopener" className="font-semibold text-primary hover:underline">
            {brand.websiteUrl.replace(/^https?:\/\/(www\.)?/, "")}
          </a>
        </div>
        </div>
      </Card>
    </PublicShell>
  );
}
