import Link from "next/link";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/Badge";
import { buttonClass } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Icon } from "@/components/ui/icons";
import { CopyButton } from "@/components/app/CopyButton";
import { formatMinutes, LOCATION_LABELS } from "@/lib/format";
import { bookingPageElementId } from "@/lib/search";
import { cn } from "@/lib/cn";

export type BookingPageCardData = {
  id: string;
  name: string;
  /** Team name, or null for a personal page or shared meeting type. */
  teamName: string | null;
  /**
   * A shared meeting type: the people it is assigned to (names of those whose assignment is on
   * first) and how many. Null for personal and team pages.
   */
  shared?: { people: string[]; total: number; on: number } | null;
  durations: number[];
  locationType: string;
  schedulingMode: string;
  isActive: boolean;
  isListed: boolean;
  /** Merchant text message reminders are on for the page. */
  textReminders: boolean;
  /**
   * `${APP_BASE_URL}${publicPath}`. For a shared meeting type, the viewer's own address when it
   * is assigned to them, else null (each person has their own address).
   */
  publicUrl: string | null;
  /** The Spanish page's URL while its variant is on, else null (its address is not found while it is off). */
  spanishUrl: string | null;
  /** Language variants, with whether each is on. */
  variants: { id: string; language: string; isActive: boolean }[];
  /** Upcoming bookings the viewer can read. */
  upcoming: number;
  /** Whether `upcoming` counts every booking of the page, or only those the viewer hosts. */
  upcomingAll: boolean;
  /** Archived by an admin: off and hidden from the default list. */
  archived?: boolean;
};

/**
 * Card shell shared by both views: an article named by its heading, with the id that
 * `/event-types#page-<id>` targets (HashTargetFocus focuses it and marks it data-targeted).
 */
const CARD_CLASS =
  "flex w-full min-w-0 scroll-mt-24 flex-col gap-3 p-5 outline-primary focus-visible:outline-3 focus-visible:outline-offset-2 data-[targeted]:outline-3 data-[targeted]:outline-offset-2";

/** Durations, location, team mode and text reminders, each kept on one line. */
function Details({ page }: { page: BookingPageCardData }) {
  const parts = [page.durations.map(formatMinutes).join(" / "), LOCATION_LABELS[page.locationType] ?? page.locationType];
  if (page.schedulingMode !== "individual") parts.push(page.schedulingMode === "round_robin" ? "Round-robin" : "Collective");
  if (page.textReminders) parts.push("Text reminders on");
  return (
    <p className="text-sm text-ink">
      {parts.map((part, i) => (
        <span key={`${i}-${part}`}>
          {i > 0 ? " · " : null}
          <span className="whitespace-nowrap">{part}</span>
        </span>
      ))}
    </p>
  );
}

/**
 * Archived or Off, the languages (admins see EN too), Unlisted and upcoming bookings. A variant that is off
 * is marked "ES off": its page is not found until it is turned on.
 */
function statusBadges(page: BookingPageCardData, english: boolean): ReactNode[] {
  return [
    page.archived ? (
      <Badge key="archived" tone="warning">
        Archived
      </Badge>
    ) : !page.isActive ? (
      <Badge key="off">Off</Badge>
    ) : null,
    english ? (
      <Badge key="en" tone="primary">
        EN
      </Badge>
    ) : null,
    ...page.variants.map((v) =>
      v.isActive ? (
        <Badge key={v.id} tone="primary">
          {v.language.toUpperCase()}
        </Badge>
      ) : (
        <Badge key={v.id} title={`The ${v.language.toUpperCase()} variant is off and does not accept bookings.`}>
          {`${v.language.toUpperCase()} off`}
        </Badge>
      ),
    ),
    !page.isListed ? <Badge key="unlisted">Unlisted</Badge> : null,
    page.upcoming ? (
      <Badge key="upcoming" tone="navy">
        {page.upcomingAll ? `${page.upcoming} upcoming` : `${page.upcoming} upcoming with you`}
      </Badge>
    ) : null,
  ].filter(Boolean);
}

function OwnerBadge({ page }: { page: BookingPageCardData }) {
  if (page.shared) return <Badge tone="navy">Meeting type</Badge>;
  return <Badge tone={page.teamName ? "primary" : "neutral"}>{page.teamName ? `Team: ${page.teamName}` : "Personal"}</Badge>;
}

/** Who a shared meeting type is assigned to: up to four names, then a count. */
function People({ shared }: { shared: NonNullable<BookingPageCardData["shared"]> }) {
  if (!shared.total) return <p className="text-sm text-muted">Not assigned to anyone yet.</p>;
  const shown = shared.people.slice(0, 4);
  const more = shared.total - shown.length;
  return (
    <p className="text-sm text-ink">
      <span className="font-semibold">
        {shared.total} {shared.total === 1 ? "person" : "people"}
      </span>
      {shared.on < shared.total ? <span className="text-muted"> ({shared.on} on)</span> : null}: {shown.join(", ")}
      {more > 0 ? ` and ${more} more` : ""}
    </p>
  );
}

/**
 * A booking page for someone who can view and share it but not change it: the name, "Personal"
 * or the team, duration, location and text reminders, the public link, Copy link, View page (a
 * new tab) and, while the Spanish variant is on, Copy Spanish link.
 */
export function BookingPageCard({ page, headingLevel = 3 }: { page: BookingPageCardData; headingLevel?: 2 | 3 }) {
  const headingId = `${bookingPageElementId(page.id)}-name`;
  const Heading = headingLevel === 2 ? "h2" : "h3";
  const badges = statusBadges(page, false);
  return (
    <Card as="article" id={bookingPageElementId(page.id)} tabIndex={-1} aria-labelledby={headingId} className={CARD_CLASS}>
      <div className="flex flex-wrap items-center gap-2">
        <Heading id={headingId} className="text-lg font-semibold text-navy">
          {page.name}
        </Heading>
        <OwnerBadge page={page} />
      </div>
      <Details page={page} />
      {badges.length ? <div className="flex flex-wrap gap-1.5">{badges}</div> : null}
      {page.publicUrl ? (
        <>
          <p className="truncate text-sm text-primary">{page.publicUrl.replace(/^https?:\/\//, "")}</p>
          <div className="mt-auto flex flex-wrap gap-2">
            <CopyButton text={page.publicUrl} label="Copy link" variant="primary" size="sm" srSuffix={` for ${page.name}`} />
            <a href={page.publicUrl} target="_blank" rel="noopener noreferrer" className={buttonClass("ghost", "sm")}>
              <Icon name="externalLink" className="size-4" />
              View page<span className="sr-only"> {page.name} (opens in a new tab)</span>
            </a>
            {page.spanishUrl ? <CopyButton text={page.spanishUrl} label="Copy Spanish link" variant="secondary" size="sm" srSuffix={` for ${page.name}`} /> : null}
          </div>
        </>
      ) : page.shared ? (
        <People shared={page.shared} />
      ) : null}
    </Card>
  );
}

/**
 * A booking page for an admin, who manages every page: the name opens the editor, with the
 * languages, status, the public link, Copy link and, when there are variants, Variants.
 */
export function ManagedBookingPageCard({ page }: { page: BookingPageCardData }) {
  const headingId = `${bookingPageElementId(page.id)}-name`;
  return (
    <Card
      as="article"
      id={bookingPageElementId(page.id)}
      tabIndex={-1}
      aria-labelledby={headingId}
      className={cn(CARD_CLASS, "relative transition-shadow hover:border-primary/40 hover:shadow-md")}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={headingId} className="text-lg font-semibold">
          <Link href={`/event-types/${page.id}`} className="text-navy after:absolute after:inset-0 after:rounded-card hover:text-primary">
            {page.name}
          </Link>
        </h3>
        <OwnerBadge page={page} />
      </div>
      <Details page={page} />
      {page.shared ? <People shared={page.shared} /> : null}
      <div className="flex flex-wrap gap-1.5">
        {page.isActive ? <Badge tone="success">Accepting bookings</Badge> : null}
        {statusBadges(page, true)}
      </div>
      {page.publicUrl ? <p className="truncate text-sm text-primary">{page.publicUrl.replace(/^https?:\/\//, "")}</p> : null}
      {/* Above the link that covers the card. */}
      <div className="relative z-10 mt-auto flex flex-wrap items-center gap-2">
        {page.publicUrl ? <CopyButton text={page.publicUrl} label="Copy link" variant="secondary" size="sm" srSuffix={` for ${page.name}`} /> : null}
        {page.shared ? (
          <Link href={`/event-types/${page.id}#people`} className={buttonClass("ghost", "sm")}>
            People<span className="sr-only"> assigned to {page.name}</span>
          </Link>
        ) : null}
        {page.variants.length ? (
          <Link href={`/event-types/${page.id}/variants`} className={buttonClass("ghost", "sm")}>
            Variants<span className="sr-only"> of {page.name}</span>
          </Link>
        ) : null}
      </div>
    </Card>
  );
}
