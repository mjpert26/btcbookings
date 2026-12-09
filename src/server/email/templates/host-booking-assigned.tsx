import { brand } from "@/theme/brand";
import { formatWhen } from "@/server/email/format";
import { Details, EmailLayout, Paragraph, PrimaryButton } from "./layout";
import { hostNoticeRows, type HostNoticeData } from "./host-booking-notice";

/**
 * Host-facing (English) notice that a manual host change gave this host a meeting (spec 9,
 * host_booking_assigned). The same details as the "New meeting booked" notice, headed with who
 * made the change. Sent on every swap, whatever the host's email notification setting (A7).
 */
export type HostAssignedData = Omit<HostNoticeData, "kind" | "cancelReason" | "dashboardUrl"> & {
  /** Who made the change. */
  actorName: string;
  /** A team admin assigned the meeting to themselves. */
  selfAssigned: boolean;
  bookingUrl: string;
};

export function hostAssignedSubject(d: HostAssignedData): { subject: string; preview: string } {
  const when = formatWhen(d.start, d.end, d.timezone, "en");
  return {
    subject: `Assigned to you: ${d.eventName} with ${d.inviteeName} on ${when.date}`,
    preview: `${d.inviteeName}, ${when.date} at ${when.time} ${when.zoneShort}`,
  };
}

export function HostBookingAssignedEmail(d: HostAssignedData) {
  return (
    <EmailLayout
      lang="en"
      preview={hostAssignedSubject(d).preview}
      logoUrl={d.logoUrl}
      heading={d.selfAssigned ? "You assigned this meeting to yourself" : `A meeting was assigned to you by ${d.actorName}`}
      footer={`${brand.productName}. You receive this notice whenever a meeting is assigned to you.`}
    >
      <Paragraph>Hi {d.hostName},</Paragraph>
      <Paragraph>You are now the host of this meeting. Outlook sends you the calendar invitation.</Paragraph>
      <Details rows={hostNoticeRows(d)} />
      <PrimaryButton href={d.bookingUrl}>Open booking</PrimaryButton>
    </EmailLayout>
  );
}
