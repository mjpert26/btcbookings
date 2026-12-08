import { brand } from "@/theme/brand";
import { formatWhen } from "@/server/email/format";
import { Details, EmailLayout, Paragraph, PrimaryButton, type DetailRow } from "./layout";

/**
 * Host-facing (English) notice that a manual host change removed this host from a meeting
 * (spec 9, host_booking_removed). Page, time, new host and who made the change only: no
 * merchant name, email, phone or answers (A7). Sent on every swap.
 */
export type HostRemovedData = {
  hostName: string;
  eventName: string;
  start: Date;
  end: Date;
  /** The recipient's IANA zone. */
  timezone: string;
  /** The host who took the meeting over, or null when unknown. */
  newHostName: string | null;
  /** Who made the change. */
  actorName: string;
  dashboardUrl: string;
  logoUrl: string;
};

export function hostRemovedSubject(d: HostRemovedData): { subject: string; preview: string } {
  const when = formatWhen(d.start, d.end, d.timezone, "en");
  return {
    subject: `Removed: ${d.eventName} on ${when.date}`,
    preview: d.newHostName ? `${d.newHostName} is the new host.` : "You are no longer the host of this meeting.",
  };
}

export function HostBookingRemovedEmail(d: HostRemovedData) {
  const when = formatWhen(d.start, d.end, d.timezone, "en");
  const rows: DetailRow[] = [
    { label: "Meeting", value: d.eventName },
    { label: "When", value: `${when.date}, ${when.range} (${when.zoneName})` },
    ...(d.newHostName ? [{ label: "New host", value: d.newHostName }] : []),
    { label: "Changed by", value: d.actorName },
  ];
  return (
    <EmailLayout
      lang="en"
      preview={hostRemovedSubject(d).preview}
      logoUrl={d.logoUrl}
      heading="You were removed from a meeting"
      footer={`${brand.productName}. You receive this notice whenever you are removed from a meeting.`}
    >
      <Paragraph>Hi {d.hostName},</Paragraph>
      <Paragraph>You are no longer the host of this meeting. Outlook removes it from your calendar.</Paragraph>
      <Details rows={rows} />
      <PrimaryButton href={d.dashboardUrl}>Open dashboard</PrimaryButton>
    </EmailLayout>
  );
}
