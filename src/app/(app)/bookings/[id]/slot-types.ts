import type { SessionUser } from "@/server/auth/session";

/**
 * Props of the booking page slots (src/app/(app)/bookings/[id]/page.tsx). Each slot is a server
 * component owned by one work package; it loads what else it needs under the viewer's
 * row-level security (withSessionUser) and renders nothing when it does not apply.
 */
export type SlotBooking = {
  id: string;
  eventTypeId: string;
  status: "confirmed" | "cancelled" | "rescheduled" | "flagged";
  startAt: Date;
  endAt: Date;
  inviteeName: string;
  importSource: string | null;
  sfLeadId: string | null;
  sfLeadStatus: string | null;
};

export type BookingSlotProps = { booking: SlotBooking; user: SessionUser };
