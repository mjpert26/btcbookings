# Outbound webhooks

Admins send booking events to other systems (n8n, a partner CRM) from **Admin > Webhooks** (`/admin/webhooks`). Each delivery is a signed HTTPS `POST` with a JSON body.

## Events

| Event | When |
|---|---|
| `booking.created` | A booking is made on any page (public page, REST API, MCP). |
| `booking.rescheduled` | A booking is moved. The payload is the new booking; `rescheduledFromId` is the old one. |
| `booking.cancelled` | A booking is cancelled by the invitee, a host, an Outlook conflict or the system. |
| `booking.reassigned` | A host is taken off a booking (round-robin reassignment, queue removal, or a manual host change by an admin or team admin). Sent once per move, for the host who left; a booking that later moves away from the same host again sends a new event. Not sent when a reassignment finds nobody free: the booking keeps its host and is flagged. |
| `booking.no_show` | A host or an admin marked the merchant as a no-show. Any endpoint can subscribe. Slim body (below). |
| `booking.no_show_removed` | The merchant no-show mark was undone. Any endpoint can subscribe. Slim body. |
| `booking.rep_no_show` | A rep no-show was recorded in `notify` mode. Only endpoints that are not limited to one team can subscribe. Slim body. |
| `booking.rep_no_show_cleared` | An admin cleared a rep no-show recorded in `notify` mode. Only endpoints that are not limited to one team can subscribe. Slim body. |
| `webhook.test` | Sent by **Send test** on the admin page. |

An endpoint subscribes to one or more events (at most eight) and can be limited to one partner's (team's) booking pages. Imported Calendly bookings never produce events.

**Rep no-show events are internal.** A rep no-show is performance data about an employee, so `booking.rep_no_show` and `booking.rep_no_show_cleared` can only be subscribed by an endpoint for all booking pages. Admin > Webhooks refuses them on an endpoint limited to a team ("Rep no-show events can only be sent to endpoints for all booking pages."), a database check constraint (`webhook_endpoints_rep_events_unscoped`) refuses them too, and the dispatcher never sends them to a team-limited endpoint. Rep no-shows recorded in `record` mode produce no event: only `notify` mode does. Do not subscribe any endpoint to the four new events until the rollback window of the release closes: older code would reject them on the Admin > Webhooks form, and no job is created while no endpoint subscribes, so older dispatchers never see them.

## Request

```
POST <endpoint URL>
Content-Type: application/json
User-Agent: BTC-Scheduler-Webhooks/1.0
BTC-Webhook-Id: <delivery id>        (the same on retries; use it to ignore duplicates)
BTC-Webhook-Event: booking.created
BTC-Signature: t=1700000000,v1=5f0c...
```

```json
{
  "id": "<event id>",
  "type": "booking.created",
  "createdAt": "2026-10-23T15:00:00.000Z",
  "data": {
    "booking": {
      "id": "…", "status": "confirmed", "createdVia": "public", "language": "en",
      "start": "2026-10-28T15:00:00.000Z", "end": "2026-10-28T15:30:00.000Z", "createdAt": "…",
      "rescheduledFromId": null,
      "eventType": { "id": "…", "name": "Financing Intro Call", "slug": "intro" },
      "team": { "id": "…", "name": "Klendify", "slug": "klendify", "partnerName": "Klendify" },
      "invitee": { "name": "…", "email": "…", "phone": "…", "timezone": "America/New_York" },
      "location": { "type": "teams", "detail": null, "joinUrl": "https://teams.microsoft.com/…" },
      "hosts": [{ "name": "…", "email": "…", "role": "primary", "active": true }],
      "answers": [{ "key": "company", "label": "Company", "value": "…" }],
      "cancellation": null
    }
  }
}
```

The payload never contains manage links, Salesforce ids, routing weights or internal flags. `team` is null for individual pages.

### No-show events

The four no-show events carry a slim body, built from the no-show record itself, with no invitee name, email, phone, answers, location, notes, undo or clear reasons, mode or Salesforce ids:

```json
{
  "id": "<event id>",
  "type": "booking.no_show",
  "createdAt": "2026-12-10T15:45:00.000Z",
  "data": {
    "booking": {
      "id": "…", "status": "confirmed",
      "start": "2026-12-10T15:00:00.000Z", "end": "2026-12-10T15:30:00.000Z",
      "eventType": { "id": "…", "name": "Financing Intro Call", "slug": "intro" },
      "team": { "id": "…", "name": "Klendify", "slug": "klendify", "partnerName": "Klendify" },
      "hosts": [{ "name": "…", "role": "primary", "active": true }]
    },
    "noShow": {
      "id": "<no-show id>", "kind": "merchant", "markedAt": "2026-12-10T15:42:00.000Z",
      "markedBy": "host", "removedAt": null, "removedBy": null, "userId": null
    }
  }
}
```

- `kind` is `merchant` or `rep`. `markedBy` and `removedBy` are `host`, `admin` or `system` (a rep no-show is recorded by `system`; `removedBy` is set on `booking.no_show_removed` and `booking.rep_no_show_cleared`). `userId` is the rep the record counts against, on the two rep events only; it is null on merchant events.
- The body is built from the record's fixed fields, so a mark followed by an undo before delivery sends two correct bodies, and a merchant record and a rep record on one booking are told apart by `noShow.id`.
- Marks and undos are audited and rate limited, and repeated marking and undoing re-sends only this slim body, so toggling never re-sends merchant contact details.

## Verifying the signature

`BTC-Signature` is `t=<unix seconds>,v1=<hex>`, where `<hex>` is HMAC-SHA256 of `<t>.<raw request body>` keyed by the endpoint's signing secret (`whsec_…`).

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(rawBody, header, secret) {
  const { t, v1 } = Object.fromEntries(header.split(",").map((p) => p.split("=")));
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  return v1.length === expected.length && timingSafeEqual(Buffer.from(v1), Buffer.from(expected));
}
```

The secret is shown once, when the endpoint is added or its secret is rotated. Rotating replaces it immediately.

## Delivery and retries

- Delivery runs through the jobs outbox, usually within a minute of the change.
- A `2xx` response is a success. Respond quickly; the request times out after 10 seconds. Redirects are not followed: a `3xx` response fails the delivery without retrying.
- `408`, `409`, `425`, `429` and `5xx` responses, timeouts, connection errors and temporary DNS failures (resolver timeout or `SERVFAIL`) are retried with exponential backoff, up to 8 attempts. `429` with `Retry-After` is honored, up to one hour.
- Any other `4xx`, and a host name that does not exist, stops retrying.
- Only public HTTPS destinations on port 443 are allowed. Host names that resolve to private, loopback, link-local or reserved addresses are refused at every attempt. The host name is resolved once per attempt and the request connects to an address that passed the check (TLS and the `Host` header still use the host name), so a DNS answer that changes between the check and the connection cannot reach an internal address.
- Refused IPv6 literals include the ranges that embed IPv4 addresses (`::/96`, `::ffff:0:0:0/96`, `64:ff9b::/96`, `2002::/16`, `2001::/32`) and site-local `fec0::/10`. A trailing dot on a host name (`localhost.`) does not get past the name checks.
- Disabling an endpoint stops its pending deliveries.
- The admin page shows each endpoint's last status and consecutive failures, and the last 50 deliveries. Delivery records are deleted after 30 days.

## Data model

- `app.webhook_endpoints`: URL, events, optional team, encrypted secret (never readable through `app_user`), enabled flag, last delivery status.
- `app.webhook_deliveries`: one row per endpoint and event, with the payload sent, status, attempts and last response.
- Triggers `bookings_webhook_events` (on `app.bookings`), `booking_hosts_webhook_events` (on `app.booking_hosts`) and `booking_no_shows_webhook_events` (on `app.booking_no_shows`, after insert and when `undone_at` is first set) add a `webhook_dispatch` job only when an enabled endpoint subscribes to the event. The no-show trigger calls the 4-argument `app.enqueue_booking_webhook(booking, event, key, extra)`, which puts `noShowId` in the job payload; the 3-argument function is unchanged. The job key is `<booking>:webhook:<event>:<no-show id>`. The dispatch handler (`src/server/webhooks/jobs.ts`) records the deliveries and enqueues `webhook_deliver` jobs.
- Every admin change is audited (`webhook.create`, `webhook.update`, `webhook.enable`, `webhook.disable`, `webhook.rotate_secret`, `webhook.test`, `webhook.delete`). Managers can read the audit log, and many receivers treat the URL path as a credential, so audit entries store only the URL's origin (`https://hooks.example.com/…`) and `urlHash`, the first 12 hex characters of the SHA-256 of the full URL, which changes when the URL changes. Migration `20261023126000_reassign_webhook_audit_hardening.sql` rewrote earlier entries to the same form. `webhook.test` is written in the same transaction as the test delivery and its job.
- The `booking.reassigned` dispatch is keyed by booking, previous host and reassignment time, so a host reassigned away from the same booking twice produces two events.
