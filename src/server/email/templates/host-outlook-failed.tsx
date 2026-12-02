import { brand } from "@/theme/brand";
import { formatWhen } from "@/server/email/format";
import { Details, EmailLayout, Paragraph, PrimaryButton, type DetailRow } from "./layout";

/** What the dead Outlook job tried to do on the host's calendar. */
export type OutlookOperation = "create" | "update" | "remove";

/**
 * Host-facing (English) alert that an Outlook event job of a booking died (FB-08). Sent to
 * the host whose calendar is wrong, whatever their notification settings.
 */
export type HostOutlookFailedData = {
  operation: OutlookOperation;
  /** For "remove": why the event should have left the calendar. */
  removeReason: "cancelled" | "rescheduled" | "host_removed" | null;
  hostName: string;
  eventName: string;
  start: Date;
  end: Date;
  timezone: string;
  inviteeName: string;
  /** The booking in the app, or null when the host can no longer open it (removed hosts). */
  bookingUrl: string | null;
  dashboardUrl: string;
  logoUrl: string;
};

const WHAT_FAILED: Record<OutlookOperation, string> = {
  create: "Adding the meeting to your Outlook calendar",
  update: "Updating the meeting on your Outlook calendar",
  remove: "Removing the meeting from your Outlook calendar",
};

function explanation(d: HostOutlookFailedData): string {
  const app = brand.productName;
  if (d.operation === "create") {
    return `${app} could not add this meeting to your Outlook calendar. The booking is confirmed, but the meeting is not on your calendar and the invitee has not received an Outlook invitation for it.`;
  }
  if (d.operation === "update") {
    return `${app} could not update this meeting on your Outlook calendar. The event on your calendar may show old details; the details below are current.`;
  }
  if (d.removeReason === "cancelled") return `This meeting was cancelled, but ${app} could not remove it from your Outlook calendar.`;
  if (d.removeReason === "rescheduled") return `This meeting moved to another time, but ${app} could not remove the old time from your Outlook calendar.`;
  return `You no longer host this meeting, but ${app} could not remove it from your Outlook calendar. The meeting itself goes ahead without you.`;
}

export function hostOutlookFailedSubject(d: HostOutlookFailedData): { subject: string; preview: string } {
  const when = formatWhen(d.start, d.end, d.timezone, "en");
  return {
    subject: `Outlook could not update your calendar: ${d.eventName} with ${d.inviteeName} on ${when.date}`,
    preview: `${WHAT_FAILED[d.operation]} failed for ${when.date} at ${when.time} ${when.zoneShort}.`,
  };
}

export function HostOutlookFailedEmail(d: HostOutlookFailedData) {
  const when = formatWhen(d.start, d.end, d.timezone, "en");
  const rows: DetailRow[] = [
    { label: "Meeting", value: d.eventName },
    { label: "When", value: `${when.date}, ${when.range} (${when.zoneName})` },
    { label: "Invitee", value: d.inviteeName },
    { label: "What failed", value: WHAT_FAILED[d.operation] },
  ];
  return (
    <EmailLayout
      lang="en"
      preview={hostOutlookFailedSubject(d).preview}
      logoUrl={d.logoUrl}
      heading="Outlook could not update your calendar"
      footer={`${brand.productName} alert. Hosts get this email whatever their notification settings.`}
    >
      <Paragraph>Hi {d.hostName},</Paragraph>
      <Paragraph>{explanation(d)}</Paragraph>
      <Details rows={rows} />
      <Paragraph>
        {d.bookingUrl
          ? "Open the booking to see the error. An admin can retry the Outlook change from the booking page."
          : "An admin can retry the Outlook change from the Admin overview."}
      </Paragraph>
      {d.bookingUrl ? <PrimaryButton href={d.bookingUrl}>Open booking</PrimaryButton> : <PrimaryButton href={d.dashboardUrl}>Open dashboard</PrimaryButton>}
    </EmailLayout>
  );
}
