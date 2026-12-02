import { createEvent, type EventAttributes } from "ics";
import { brand } from "@/theme/brand";

export type IcsInput = {
  /** Stable UID: the first booking in a reschedule chain, so updates replace the entry. */
  uid: string;
  sequence: number;
  start: Date;
  end: Date;
  title: string;
  description?: string;
  location?: string;
  url?: string;
  /** Display name (CN) on the ORGANIZER line, normally the host. */
  organizerName?: string;
  /**
   * Address on the ORGANIZER line: the scheduling address the invitee emails are sent from
   * (EMAIL_FROM, as "Name <address>" or a bare address). Without a valid address the file has
   * no ORGANIZER line, because RFC 5545 requires a mailto value there.
   */
  organizerEmail?: string;
  cancelled?: boolean;
};

function toDateArray(d: Date): [number, number, number, number, number] {
  return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes()];
}

/** The address in "Name <address>" or a bare address; null when there is none. */
export function mailboxAddress(from: string | undefined): string | null {
  const value = from?.trim() ?? "";
  const address = /<([^<>\s]+)>$/.exec(value)?.[1] ?? value;
  return /^[^\s<>@"]+@[^\s<>@"]+\.[^\s<>@"]+$/.test(address) ? address : null;
}

function organizer(input: IcsInput): EventAttributes["organizer"] | undefined {
  const email = mailboxAddress(input.organizerEmail);
  if (!email) return undefined;
  // The CN is written as a quoted parameter value, which cannot contain quotes or control characters.
  const name = input.organizerName?.replace(/["\u0000-\u001f\u007f]/g, "").trim();
  return { name: name || brand.name, email };
}

/** Builds an iCalendar file (METHOD:PUBLISH) for the invitee. Times are UTC. */
export function buildIcs(input: IcsInput): string {
  const attrs: EventAttributes = {
    uid: input.uid,
    sequence: input.sequence,
    start: toDateArray(input.start),
    startInputType: "utc",
    startOutputType: "utc",
    end: toDateArray(input.end),
    endInputType: "utc",
    endOutputType: "utc",
    title: input.title,
    description: input.description,
    location: input.location,
    url: input.url,
    status: input.cancelled ? "CANCELLED" : "CONFIRMED",
    busyStatus: "BUSY",
    productId: "btc-scheduler",
    organizer: organizer(input),
  };
  const { error, value } = createEvent(attrs);
  if (error || !value) throw error ?? new Error("Could not build calendar file");
  return value;
}
