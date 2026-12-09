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
 * | org_calendar_check        | graph                | delta cron, Admin > Settings button |
 * | email_send                | email                | booking, graph conflict detection   |
 * | sf_lead_create            | salesforce (lane)    | booking (confirm, reschedule; if on)|
 * | sf_lead_owner_sync        | salesforce (lane)    | host swap, Re-sync Salesforce owner |
 * | rep_no_show_check         | no-shows (lane)      | rep no-show sweep                   |
 * | rep_no_show_followup      | no-shows (lane)      | rep no-show check (rep_no_show)     |
 * | sf_rep_no_show_task       | salesforce (lane)    | rep no-show check, clear (SQL)      |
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
  /**
   * role: set by a host swap that removed the primary. The handler then skips the delete only
   * when the user is again an active primary (app.outlook_delete_superseded, 3 arguments).
   */
  graph_event_delete: { bookingId: string; userId: string; graphEventId: string | null; role?: "primary" | "collective" };
  graph_subscription_ensure: { userId: string };
  graph_delta_sync: { userId: string };
  /** Probes mailboxes for the Outlook organization connection (src/server/graph/org-access.ts). */
  org_calendar_check: { scope: "all" | "stale" };
  email_send: {
    template:
      | "booking_confirmed"
      | "booking_rescheduled"
      | "booking_cancelled"
      | "booking_reminder"
      | "host_conflict_flagged"
      | "host_booking_notice"
      | "host_booking_reminder"
      | "host_outlook_failed"
      | "booking_host_changed"
      | "host_booking_assigned"
      | "host_booking_removed";
    bookingId: string;
    /** "invitee" or a user id for host-facing mail. */
    recipient: "invitee" | { userId: string };
    /** Reminder offset in minutes, for booking_reminder and host_booking_reminder. */
    offsetMin?: number;
    /** host_outlook_failed: what the dead Outlook job tried to do, and that job's id. */
    outlook?: { operation: "create" | "update" | "remove"; jobId: string };
    /** booking_host_changed, host_booking_assigned, host_booking_removed: the manual host swap. */
    swap?: HostSwapRef;
  };
  /** isReschedule: the job of a rescheduled booking, which only updates an existing Lead. */
  sf_lead_create: { bookingId: string; isReschedule?: boolean };
  /**
   * Level-triggered Salesforce Lead owner sync to the booking's current primary host
   * (src/server/salesforce/owner-sync.ts). requestId is the swap id or the re-sync id.
   * overrideOwnerGuard is true only for an admin re-sync with the override (spec 3.6).
   */
  sf_lead_owner_sync: { bookingId: string; trigger: "swap" | "resync"; requestId: string; overrideOwnerGuard?: boolean };
  /** One rep no-show evaluation (src/server/no-shows/jobs.ts). attempt matches rep_no_show_checks.attempt. */
  rep_no_show_check: { bookingId: string; attempt: number };
  /** The late-action read 24 hours after a rep_no_show outcome (spec 6.7). */
  rep_no_show_followup: { bookingId: string; checkId: string };
  /** Create or clear the "BTC Scheduler: Rep No-Show" Task on the Lead (src/server/salesforce/no-show-task.ts). */
  sf_rep_no_show_task: { bookingId: string; noShowId: string; action: "create" | "clear" };
  slack_membership_sync: { teamId: string; teamMemberId: string };
  /** Applies one member's status to the team's Slack user group (when one is linked). */
  slack_usergroup_sync: { teamId: string; teamMemberId: string };
  booking_reassign: { bookingId: string; fromUserId: string; reason: string };
  /** Text message through SendBlue. "invitee" texts the merchant; a user id texts that host. */
  sms_send: { template: "booking_reminder"; bookingId: string; recipient: "invitee" | { userId: string }; offsetMin: number };
  /** Slack direct message to a host: a reminder, or a notice that a booking changed. */
  slack_dm_send:
    | { template: "booking_reminder"; bookingId: string; userId: string; offsetMin: number }
    | { template: "booking_notice"; bookingId: string; userId: string; event: BookingNoticeEvent }
    /** The host removed by a manual swap (gated by SLACK_HOST_DMS). */
    | { template: "booking_removed"; bookingId: string; userId: string }
    /** The rep a notify-mode rep no-show counts against (sent whenever the bot token is set). */
    | { template: "rep_no_show"; bookingId: string; userId: string; noShowId: string };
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

/**
 * A manual host swap, carried by its emails so the text can name the actor and both hosts.
 * Ids only; names are loaded when the email is sent.
 */
export type HostSwapRef = { swapId: string; actorUserId: string; fromUserId: string; toUserId: string };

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

/**
 * Job kinds run only by /api/cron/salesforce-jobs (src/server/salesforce/lane.ts), behind the
 * n8n circuit breakers. The main worker never claims them, so a slow n8n or Salesforce never
 * delays confirmation emails, Outlook or Slack.
 */
export const SALESFORCE_JOB_KINDS = [
  "sf_lead_create",
  "sf_lead_owner_sync",
  "rep_no_show_check",
  "rep_no_show_followup",
  "sf_rep_no_show_task",
] as const;
export type SalesforceJobKind = (typeof SALESFORCE_JOB_KINDS)[number];

export type JobKind = keyof JobPayloads;
