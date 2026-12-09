import { render } from "@react-email/render";
import type { ReactElement } from "react";
import { BookingCancelledEmail } from "@/server/email/templates/booking-cancelled";
import { BookingHostChangedEmail, hostChangedSubject, type HostChangedEmailData } from "@/server/email/templates/booking-host-changed";
import { BookingConfirmedEmail } from "@/server/email/templates/booking-confirmed";
import { BookingReminderEmail } from "@/server/email/templates/booking-reminder";
import { BookingRescheduledEmail } from "@/server/email/templates/booking-rescheduled";
import { HostBookingAssignedEmail, hostAssignedSubject, type HostAssignedData } from "@/server/email/templates/host-booking-assigned";
import { HostBookingNoticeEmail, hostNoticeSubject, type HostNoticeData } from "@/server/email/templates/host-booking-notice";
import { HostBookingRemovedEmail, hostRemovedSubject, type HostRemovedData } from "@/server/email/templates/host-booking-removed";
import { HostBookingReminderEmail, hostReminderSubject, type HostReminderData } from "@/server/email/templates/host-booking-reminder";
import {
  HostConflictFlaggedEmail,
  hostConflictSubject,
  type HostConflictData,
} from "@/server/email/templates/host-conflict-flagged";
import { HostOutlookFailedEmail, hostOutlookFailedSubject, type HostOutlookFailedData } from "@/server/email/templates/host-outlook-failed";
import { inviteeSubject, type InviteeEmailData, type InviteeKind } from "@/server/email/templates/invitee";

export type RenderedEmail = { subject: string; html: string; text: string };

async function finish(subject: string, element: ReactElement): Promise<RenderedEmail> {
  const [html, text] = await Promise.all([render(element), render(element, { plainText: true })]);
  return { subject, html, text };
}

const INVITEE_COMPONENTS: Record<InviteeKind, (d: InviteeEmailData) => ReactElement> = {
  confirmed: BookingConfirmedEmail,
  rescheduled: BookingRescheduledEmail,
  cancelled: BookingCancelledEmail,
  reminder: BookingReminderEmail,
};

export function renderInviteeEmail(kind: InviteeKind, data: InviteeEmailData): Promise<RenderedEmail> {
  return finish(inviteeSubject(kind, data).subject, INVITEE_COMPONENTS[kind](data));
}

export function renderHostNotice(data: HostNoticeData): Promise<RenderedEmail> {
  return finish(hostNoticeSubject(data).subject, HostBookingNoticeEmail(data));
}

export function renderHostConflict(data: HostConflictData): Promise<RenderedEmail> {
  return finish(hostConflictSubject(data).subject, HostConflictFlaggedEmail(data));
}

export function renderHostOutlookFailed(data: HostOutlookFailedData): Promise<RenderedEmail> {
  return finish(hostOutlookFailedSubject(data).subject, HostOutlookFailedEmail(data));
}

export function renderHostReminder(data: HostReminderData): Promise<RenderedEmail> {
  return finish(hostReminderSubject(data).subject, HostBookingReminderEmail(data));
}

/** booking_host_changed: the invitee's notice of a manual host change (en and es). */
export function renderHostChangedEmail(data: HostChangedEmailData): Promise<RenderedEmail> {
  return finish(hostChangedSubject(data).subject, BookingHostChangedEmail(data));
}

/** host_booking_assigned: the new host of a manual host change (English). */
export function renderHostAssigned(data: HostAssignedData): Promise<RenderedEmail> {
  return finish(hostAssignedSubject(data).subject, HostBookingAssignedEmail(data));
}

/** host_booking_removed: the host a manual host change removed (English, no merchant details). */
export function renderHostRemoved(data: HostRemovedData): Promise<RenderedEmail> {
  return finish(hostRemovedSubject(data).subject, HostBookingRemovedEmail(data));
}
