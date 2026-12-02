import type { PartnerEmailTemplate } from "@/server/salesforce/partner-extras";

/**
 * Job kinds and their payloads. This is the contract between the module that enqueues a
 * job and the module that handles it. Payloads carry ids only; handlers load fresh state.
 *
 * | kind                      | handler module       | enqueued by                        |
 * |---------------------------|----------------------|------------------------------------|
 * | graph_event_upsert        | graph                | booking (create, reschedule)        |
 * | graph_event_delete        | graph                | booking (cancel, host change)       |
 * | graph_subscription_ensure | graph                | sign-in, renewal cron               |
 * | graph_delta_sync          | graph                | notifications, delta cron           |
 * | email_send                | email                | booking, graph conflict detection   |
 * | sf_lead_create            | salesforce           | booking (confirm, reschedule; if on)|
 * | slack_membership_sync     | slack                | membership changes (any source)     |
 * | slack_usergroup_sync      | slack                | membership changes (any source)     |
 * | booking_reassign          | booking              | queue sync (removal_policy=reassign)|
 * | sms_send                  | sms                  | booking (reminders, if enabled)     |
 * | slack_dm_send             | slack                | booking (agent reminders, if enabled)|
 * | slack_channel_post        | slack                | booking (SLACK_BOOKINGS_CHANNEL set)|
 * | webhook_dispatch          | webhooks             | bookings triggers (booking events)  |
 * | webhook_deliver           | webhooks             | webhook_dispatch, admin test        |
 * | slack_admin_alert         | alerts               | alerts cron                         |
 * | outlook_reconnect_email   | alerts               | alerts cron (connection broke)      |
 * | partner_email             | email                | salesforce (lead outcome, partner email option on) |
 */
export type JobPayloads = {
  graph_event_upsert: { bookingId: string };
  graph_event_delete: { bookingId: string; userId: string; graphEventId: string | null };
  graph_subscription_ensure: { userId: string };
  graph_delta_sync: { userId: string };
  email_send: {
    template:
      | "booking_confirmed"
      | "booking_rescheduled"
      | "booking_cancelled"
      | "booking_reminder"
      | "host_conflict_flagged"
      | "host_booking_notice"
      | "host_booking_reminder"
      | "host_outlook_failed";
    bookingId: string;
    /** "invitee" or a user id for host-facing mail. */
    recipient: "invitee" | { userId: string };
    /** Reminder offset in minutes, for booking_reminder and host_booking_reminder. */
    offsetMin?: number;
    /** host_outlook_failed: what the dead Outlook job tried to do, and that job's id. */
    outlook?: { operation: "create" | "update" | "remove"; jobId: string };
  };
  /** isReschedule: the job of a rescheduled booking, which only updates an existing Lead. */
  sf_lead_create: { bookingId: string; isReschedule?: boolean };
  slack_membership_sync: { teamId: string; teamMemberId: string };
  /** Applies one member's status to the team's Slack user group (when one is linked). */
  slack_usergroup_sync: { teamId: string; teamMemberId: string };
  booking_reassign: { bookingId: string; fromUserId: string; reason: string };
  /** Text message through SendBlue. "invitee" texts the merchant; a user id texts that host. */
  sms_send: { template: "booking_reminder"; bookingId: string; recipient: "invitee" | { userId: string }; offsetMin: number };
  /** Slack direct message to a host: a reminder, or a notice that a booking changed. */
  slack_dm_send:
    | { template: "booking_reminder"; bookingId: string; userId: string; offsetMin: number }
    | { template: "booking_notice"; bookingId: string; userId: string; event: BookingNoticeEvent };
  /** Post to the Slack bookings channel (SLACK_BOOKINGS_CHANNEL) that a booking changed. */
  slack_channel_post: { template: "booking_notice"; bookingId: string; event: BookingNoticeEvent };
  /** One booking event; inserted by the app.bookings and app.booking_hosts triggers. */
  webhook_dispatch: { bookingId: string; event: string; eventId: string; occurredAt: string };
  /** One delivery to one endpoint (app.webhook_deliveries). bookingId is absent for test deliveries. */
  webhook_deliver: { deliveryId: string; bookingId?: string };
  /**
   * One message to the admin Slack channel (SLACK_ADMIN_NOTIFY_CHANNEL). The text is built
   * when the alerts cron detects the conditions, so it is carried in the payload. It never
   * holds tokens, secrets or invitee contact details.
   */
  slack_admin_alert: { text: string };
  /** Email asking a host to reconnect Outlook after their connection turned broken. */
  outlook_reconnect_email: { userId: string };
  /**
   * Partner notification (docs/partner-extras.md). The template is decided by the lead
   * outcome when it is recorded; recipients and booking data are loaded when it is sent.
   */
  partner_email: { bookingId: string; template: PartnerEmailTemplate };
};

/** Booking changes that Slack booking notices report (slack_dm_send and slack_channel_post). */
export type BookingNoticeEvent = "created" | "rescheduled" | "cancelled" | "reassigned";

/**
 * Job kinds that carry booking reminders (all channels). email_send also carries the
 * other booking emails, so a worker limited to these kinds sends those too.
 */
export const REMINDER_JOB_KINDS = ["email_send", "sms_send", "slack_dm_send"] as const;

/**
 * Job kinds run only by /api/cron/graph-delta-jobs. The main /api/cron/jobs worker never
 * claims them, so slow or failing mailboxes cannot hold up Outlook writes, emails,
 * Salesforce leads or webhooks.
 */
export const DELTA_JOB_KINDS = ["graph_delta_sync"] as const;

export type JobKind = keyof JobPayloads;
