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
import {
  calendlySlugTarget,
  findOwner,
  listPublicEventTypes,
  listTeamMemberEventTypes,
  loadPublicEventType,
  mergedEventRedirect,
  toPublicEventType,
} from "@/server/booking/load";
import { slugSchema } from "@/server/booking/validation";
import type { OwnerRef, PublicEventCard } from "@/server/booking/types";
import { brand } from "@/theme/brand";
import { getPartnerBranding } from "@/server/teams/branding";
import { eventDetails } from "./branding";
import { PublicShell } from "./PublicShell";
import { BookingFlow } from "./BookingFlow";
import { Avatar, Card, IconClock, IconLocation } from "./bits";

/** Server-rendered public pages. Each loads only public-safe data (see server/booking/load). */

function validRef(kind: "user" | "team", slug: string, memberSlug = ""): OwnerRef | null {
  if (!slugSchema.safeParse(slug).success) return null;
  if (!memberSlug) return { kind, slug };
  return kind === "team" && slugSchema.safeParse(memberSlug).success ? { kind, slug, memberSlug } : null;
}

/**
 * What a top-level slug names: an active person first, then a team. People and teams share one
 * namespace (the slug triggers of migration 20261209140000), so both match only for a legacy
 * collision, where the person wins.
 */
export const ownerKindOf = cache(async function ownerKindOf(slug: string): Promise<"user" | "team" | null> {
  if (!slugSchema.safeParse(slug).success) return null;
  const db = service();
  if (await findOwner(db, { kind: "user", slug })) return "user";
  if (await findOwner(db, { kind: "team", slug })) return "team";
  return null;
});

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

const loadEvent = cache(async function loadEvent(kind: "user" | "team", ownerSlug: string, memberSlug: string, eventSlug: string, language: Locale) {
  const ref = validRef(kind, ownerSlug, memberSlug);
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

export async function eventMetadata(kind: "user" | "team", ownerSlug: string, eventSlug: string, language: Locale, memberSlug = ""): Promise<Metadata> {
  const found = await loadEvent(kind, ownerSlug, memberSlug, eventSlug, language);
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

export async function EventBookingPage(props: { kind: "user" | "team"; ownerSlug: string; eventSlug: string; language: Locale; memberSlug?: string }) {
  const found = await loadEvent(props.kind, props.ownerSlug, props.memberSlug ?? "", props.eventSlug, props.language);
  if (!found) notFound();
  const { event, windowEnd, partner } = found;
  const t = await getTranslations({ locale: event.language, namespace: "public" });
  const siteKey = await turnstileSiteKey();
  const show = eventDetails(partner);

  return (
    <PublicShell locale={event.language} alternates={event.alternates} partner={partner}>
      <Card className="overflow-hidden md:grid md:grid-cols-[18rem_minmax(0,1fr)]">
        <aside className="border-b border-border bg-surface-alt/60 p-5 sm:p-6 md:border-b-0 md:border-r">
          {event.host && event.team ? (
            <p className="mb-3 text-sm font-medium uppercase tracking-wide text-muted">
              {partner?.heading ?? t("teamMeeting", { team: partner?.displayName ?? event.team.name })}
            </p>
          ) : null}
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
  const t = await getTranslations({ locale: language, namespace: "public" });
  const owner = listing.owner;
  const other: Locale = language === "en" ? "es" : "en";
  const hasOther = listing.languages.includes(other);
  const base = `/${owner.slug}`;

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
        <EventCards events={listing.events} show={eventDetails(partner)} minutes={(n) => t("minutes", { count: n })} location={(type) => t(`location.${type}`)} />
      </div>
    </PublicShell>
  );
}

function EventCards(props: {
  events: PublicEventCard[];
  show: { duration: boolean; description: boolean };
  minutes: (n: number) => string;
  location: (type: PublicEventCard["locationType"]) => string;
}) {
  return (
    <ul className="grid gap-4 sm:grid-cols-2">
      {props.events.map((e) => (
        <li key={e.path}>
          <Link
            href={e.path}
            lang={e.language}
            className="group block h-full rounded-brand border border-border border-t-4 border-t-primary bg-white p-5 transition-shadow hover:shadow-md"
          >
            <h2 className="text-lg font-semibold group-hover:text-primary">{e.name}</h2>
            <p className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted">
              {props.show.duration ? (
                <span className="inline-flex items-center gap-1.5">
                  <IconClock />
                  {durationText(e.durations, props.minutes)}
                </span>
              ) : null}
              <span className="inline-flex items-center gap-1.5">
                <IconLocation type={e.locationType} />
                {props.location(e.locationType)}
              </span>
            </p>
            {props.show.description && e.description ? <p className="mt-3 line-clamp-3 text-sm text-ink/80">{e.description}</p> : null}
          </Link>
        </li>
      ))}
    </ul>
  );
}

const loadMemberListing = cache(async function loadMemberListing(teamSlug: string, memberSlug: string, language: Locale) {
  if (!slugSchema.safeParse(teamSlug).success || !slugSchema.safeParse(memberSlug).success) return null;
  return listTeamMemberEventTypes(service(), teamSlug, memberSlug, language);
});

/** The single team page bookable with this member, when there is exactly one. */
async function onlyMemberEvent(teamSlug: string, memberSlug: string, language: Locale): Promise<PublicEventCard | null> {
  const listing = await loadMemberListing(teamSlug, memberSlug, language);
  return listing && listing.events.length === 1 ? listing.events[0] : null;
}

/** The type slug and language of a /{team}/{person}/{type}[/{language}] path. */
function memberEventOf(card: PublicEventCard): { eventSlug: string; language: Locale } {
  const parts = card.path.split("/").filter(Boolean);
  return { eventSlug: parts[2], language: card.language };
}

/**
 * Team pages bookable with one member (/{team}/{person}[/es]). With exactly one, its booking page
 * is shown here directly; with several, a list linking to /{team}/{person}/{type}.
 */
async function TeamMemberPage(props: { teamSlug: string; memberSlug: string; language: Locale }) {
  const listing = await loadMemberListing(props.teamSlug, props.memberSlug, props.language);
  if (!listing) notFound();
  if (listing.events.length === 1) {
    const only = memberEventOf(listing.events[0]);
    return <EventBookingPage kind="team" ownerSlug={props.teamSlug} memberSlug={props.memberSlug} eventSlug={only.eventSlug} language={only.language} />;
  }
  const { team, member } = listing;
  const partner = await getPartnerBranding(team.id);
  const t = await getTranslations({ locale: props.language, namespace: "public" });
  const other: Locale = props.language === "en" ? "es" : "en";
  const base = `/${team.slug}/${member.slug}`;
  return (
    <PublicShell
      locale={props.language}
      alternates={listing.languages.includes(other) ? [{ language: other, path: other === "en" ? base : `${base}/${other}` }] : []}
      partner={partner}
    >
      <div className="mx-auto max-w-3xl">
        <div className="mb-8 flex flex-col items-center text-center">
          <Avatar name={member.name} photoUrl={member.photoUrl} size={80} alt={t("hostPhotoAlt", { name: member.name })} />
          <h1 className="mt-3 text-2xl font-bold">{member.name}</h1>
          <p className="mt-2 text-muted">{t("teamMeeting", { team: partner?.displayName ?? team.name })}</p>
          <p className="mt-4 text-sm font-semibold uppercase tracking-wide text-muted">{t("eventsHeading")}</p>
        </div>
        <EventCards events={listing.events} show={eventDetails(partner)} minutes={(n) => t("minutes", { count: n })} location={(type) => t(`location.${type}`)} />
      </div>
    </PublicShell>
  );
}

/** /{slug}: a person's or a team's listing. */
export async function TopLevelPage(props: { slug: string; searchParams: SearchParams }) {
  const kind = await ownerKindOf(props.slug);
  if (!kind) await redirectCalendlyAddress(props.slug, [], props.searchParams);
  if (!kind) notFound();
  return <OwnerListingPage kind={kind} ownerSlug={props.slug} lang={props.searchParams.lang} />;
}

export async function topLevelMetadata(slug: string, lang?: string | string[]): Promise<Metadata> {
  const kind = await ownerKindOf(slug);
  if (kind === "team") return teamListingMetadata(slug, lang);
  if (kind === "user") {
    const listing = await loadListing("user", slug, listingLanguage(lang));
    return listing ? { title: listing.owner.name } : { title: "404" };
  }
  return { title: "404" };
}

/**
 * /{first}/{second}[/es]:
 * - a person: their page or shared meeting type with that slug; else a page merged into a shared
 *   meeting type moves permanently to its new address; else the Calendly address redirect.
 * - a team: the team's page with that slug; else that member's team pages (TeamMemberPage).
 */
export async function SecondSegmentPage(props: { first: string; second: string; language: Locale; searchParams: SearchParams }) {
  const { first, second, language } = props;
  const kind = await ownerKindOf(first);
  if (kind === "user") {
    if (await loadEvent("user", first, "", second, language)) {
      return <EventBookingPage kind="user" ownerSlug={first} eventSlug={second} language={language} />;
    }
    const moved = slugSchema.safeParse(second).success ? await mergedEventRedirect(service(), first, second, language) : null;
    if (moved) permanentRedirect(moved + queryString(props.searchParams));
    notFound();
  }
  if (kind === "team") {
    if (await loadEvent("team", first, "", second, language)) {
      return <EventBookingPage kind="team" ownerSlug={first} eventSlug={second} language={language} />;
    }
    return <TeamMemberPage teamSlug={first} memberSlug={second} language={language} />;
  }
  await redirectCalendlyAddress(first, language === "en" ? [second] : [second, language], props.searchParams);
  notFound();
}

export async function secondSegmentMetadata(first: string, second: string, language: Locale): Promise<Metadata> {
  const kind = await ownerKindOf(first);
  if (!kind) return { title: "404" };
  const direct = await eventMetadata(kind, first, second, language);
  if (direct.title !== "404" || kind === "user") return direct;
  const only = await onlyMemberEvent(first, second, language);
  if (only) {
    const m = memberEventOf(only);
    return eventMetadata("team", first, m.eventSlug, m.language, second);
  }
  const listing = await loadMemberListing(first, second, language);
  return listing ? { title: `${listing.member.name} · ${listing.team.name}` } : { title: "404" };
}

/** /{team}/{person}/{type}[/es]: a team page booked with that member. */
export async function TeamMemberEventPage(props: { teamSlug: string; memberSlug: string; eventSlug: string; language: Locale }) {
  if ((await ownerKindOf(props.teamSlug)) !== "team") notFound();
  return <EventBookingPage kind="team" ownerSlug={props.teamSlug} memberSlug={props.memberSlug} eventSlug={props.eventSlug} language={props.language} />;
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
