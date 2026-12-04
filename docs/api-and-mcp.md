# REST API and MCP server

BTC Scheduler exposes the same capabilities two ways:

- **MCP server** for AI assistants (Claude and other Model Context Protocol clients), at `<APP_BASE_URL>/mcp` (production: `https://book.bigthinkcapital.com/mcp`). Admins normally reach it through the BTC MCP Gateway at `https://mcp.bigthinkcapital.com/mcp`, where it is the system `btc_scheduler`; see [BTC MCP Gateway](#btc-mcp-gateway).
- **REST API** for scripts and automations, at `<APP_BASE_URL>/api/v1`. The description is at `/api/v1/openapi.json`.

Both are for admins only (below) and act as the signed-in admin, with that admin's current role and permissions. Both use the service layer in `src/server/api/services/`, under row-level security. Every change is recorded in the audit log with its channel (`api` or `mcp`). Bookings scheduled, rescheduled or cancelled through either write exactly one `booking.*` entry each, from the booking engine; see [`audit-log.md`](audit-log.md).

**Admins only.** Only admins can use either; agents and managers cannot use the REST API or the MCP server at all. A request with a valid API key or OAuth access token whose user is not currently an active admin is refused with HTTP 403 and error code `admin_only` (REST: `{ "error": { "code": "admin_only", "message": ... } }`; MCP: `{ "error": "admin_only", "error_description": ... }`, without a `WWW-Authenticate` challenge). The check is in `authenticateBearer()` (`src/server/api/token-auth.ts`), which both endpoints use, and reads the user's role on every request: demoting an admin stops their keys and tokens at once, and promoting them again restores them. Refused requests are neither rate limited nor written to the request log, like requests without a valid token, and they do not update the token's last use (`api_tokens.last_used_at`, shown for API keys as **Last used** in Settings and Admin > Integrations), which only admitted requests record. Settings > Integrations, its actions (`createMyApiKey()`, `revokeToken()`, `disconnectApp()`, which check `app.is_admin()`) and OAuth consent are admin-only as well; the rule is `canUseIntegrations()` in `src/lib/permissions.ts`.

## Roles

Only admins reach the REST API and MCP server (see above). Below that gate, the services and tools still check each caller's role, as in this table, and row-level security, so the gate is not the only control.

| Role | Bookings | Booking pages | Users | Audit log |
|---|---|---|---|---|
| Agent (`user`) | Own bookings only | Own pages and pages of teams they belong to (read) | Directory | No |
| Manager (`manager`) | All (read) | All (read): every user's and team's pages, also on the web app's Booking pages list | Directory | Read |
| Admin (`admin`) | All | All: create (for themselves, any active user with `ownerUserId`, or a team with `teamId`), edit, turn on or off, delete, questions | Add users, change roles, deactivate | Read |

Only admins create or change booking pages; the page services refuse other roles with `403 forbidden` ("Only admins can create or change booking pages."). Team admins also manage their teams' members, but not their teams' pages. In the web app, agents see only the teams where they are an active member or a team admin, and on Event types their own pages and those teams' pages, read-only (`src/server/teams/access.ts`); managers see every page there, read-only; `list_teams` and `get_team` are reached only by admins, who see every team. The matrix lives in `src/lib/permissions.ts`.

## MCP server

### Connecting

- **Through the BTC MCP Gateway** (recommended): connect Claude to the gateway at `https://mcp.bigthinkcapital.com/mcp`, then open My connections on the gateway and connect BTC Scheduler. Its tools appear with the `btc_scheduler__` prefix.
- **Directly** (claude.ai or the desktop app): Settings > Connectors > Add custom connector, then paste `https://book.bigthinkcapital.com/mcp`. Sign in with Microsoft and approve the connection.
- **Claude Code, directly**: `claude mcp add --transport http btc-scheduler https://book.bigthinkcapital.com/mcp`

Only admins can approve a connection: for anyone else the consent screen says "Only admins can connect apps to BTC Scheduler." and offers nothing to approve. Admins see and disconnect their connected apps under **Settings > Integrations** (account menu > API keys and apps).

### Authorization

The app is an OAuth 2.1 authorization server, following the MCP authorization specification.

| Endpoint | URL |
|---|---|
| Protected resource metadata (RFC 9728) | `<MCP origin>/.well-known/oauth-protected-resource` |
| Authorization server metadata (RFC 8414) | `<APP_BASE_URL>/.well-known/oauth-authorization-server` |
| Dynamic client registration (RFC 7591) | `<APP_BASE_URL>/api/oauth/register` |
| Authorization (consent screen) | `<APP_BASE_URL>/oauth/authorize` |
| Token | `<APP_BASE_URL>/api/oauth/token` |
| Revocation (RFC 7009) | `<APP_BASE_URL>/api/oauth/revoke` |

- **Clients.** Public clients only. PKCE (S256) is required.
- **Callback URLs.** Clients register themselves, but only with callback (redirect) URLs on the allowlist in **Admin > Integrations**. The defaults are Claude's callback URLs and loopback URLs for local clients (`http://localhost:*/callback`). An admin can also register a client by hand.
- **Tokens.** Access tokens last one hour and are bound to the MCP resource (RFC 8707). Refresh tokens last 30 days and rotate on every use; presenting a rotated refresh token revokes the whole connection. Only SHA-256 hashes of tokens are stored.
- **Access changes.** Deactivating a user (Admin > Users, `PATCH /api/v1/users/{id}` with `isActive: false`, or the MCP `update_user` tool) ends their access in the same transaction: web sessions and unused authorization codes are deleted, and unexpired API keys and OAuth tokens are revoked. The audit entry records the counts. A token refresh or code exchange in flight finishes first and its new tokens are revoked with the rest, or it waits and is refused. Reactivating restores none of them, and also revokes any key or session that a request already in flight created during the deactivation. An admin cannot deactivate themselves (`409 self_deactivation`). Disabling a client revokes its connections.
- **Sign in as.** API keys and OAuth tokens always act as their owner. An admin signed in as someone in the web app cannot create or revoke that person's keys, disconnect their apps or approve an app for them. Audit entries from `GET /audit` and `list_audit_log` include `impersonator` and `impersonatorUserId` when an admin was signed in as the actor.
- **API key lifetime.** Every API key expires within 365 days; `createApiKey()` refuses any other lifetime, including none. Keys created before this limit keep their expiry.

### Transport

Streamable HTTP, stateless and JSON-only. `POST /mcp` takes one JSON-RPC message per request and answers with JSON. A JSON-RPC batch (an array) is rejected with HTTP 400 and error `-32600` ("Batch requests are not supported"), after counting once against the caller's rate limit, so a batch cannot multiply the calls one request makes. This also applies to clients that negotiate 2025-03-26; the BTC MCP Gateway and common MCP clients send single messages. `GET /mcp` and `DELETE /mcp` return 405, because the server never streams. The supported protocol versions are 2025-11-25, 2025-06-18 and 2025-03-26.

### Tools

Every caller is an admin (see **Admins only** at the top of this page); the Role column is the check the tool itself applies.

| Tool | What it does | Role (tool check) |
|---|---|---|
| `whoami` | The user, role, capabilities and teams | All |
| `list_bookings`, `get_booking` | Bookings the user may see, with answers and history (the booking's audit entries with field-level changes, read under the caller's row-level security) | All |
| `find_available_times` | Open slots on a booking page | All |
| `schedule_meeting` | Book a meeting (Outlook event and invitee email, as on the public page) | All |
| `cancel_booking`, `reschedule_booking` | As host, page owner, team admin or admin | All (RLS decides) |
| `list_booking_pages`, `get_booking_page` | Booking pages with public URLs | All |
| `create_booking_page`, `update_booking_page`, `delete_booking_page` | Manage pages (create for any active user with `ownerUserId`, or a team with `teamId`) | Admin |
| `add_question`, `update_question`, `remove_question`, `set_questions` | Booking form questions | Admin |
| `list_teams`, `get_team`, `add_team_member`, `remove_team_member` | Teams | All (team admins and admins can change) |
| `list_users` | User directory | All |
| `create_user`, `update_user` | Add users, change roles and active state | Admin |
| `list_audit_log` | Search the audit log | Manager, Admin |

Every role sees the same tool list, and a tool the caller's role may not use is refused when called ("Your role does not allow this tool."). The list is not filtered by role because the BTC MCP Gateway keeps one tool table for everyone and re-syncs it with whichever person's token it holds.

### BTC MCP Gateway

`mcp.bigthinkcapital.com` is the BTC MCP Gateway, which fronts many internal systems. Do not attach that domain to this project or set `MCP_BASE_URL` to it. BTC Scheduler is registered on the gateway as the per-person system `btc_scheduler`:

| Setting | Value |
|---|---|
| Upstream URL | `https://book.bigthinkcapital.com/mcp` (must equal `<APP_BASE_URL>/mcp`, the resource tokens are bound to) |
| Auth | Per person (delegated OAuth). The gateway registers itself through dynamic client registration as a public client with PKCE S256 and scope `scheduler`. Nothing is pasted. |
| Callback allowed here | `https://mcp.bigthinkcapital.com/api/connect/btc_scheduler/callback` (Admin > Integrations > Allowed callback URLs) |

Each admin connects their own BTC Scheduler account on the gateway, so tool calls run as that admin here. A person who is not a BTC Scheduler admin cannot connect (the consent screen says "Only admins can connect apps to BTC Scheduler."), and a connected person who stops being an admin gets 403 `admin_only` on every call. Grant the system on the gateway only to BTC Scheduler admins. The gateway's own grants and tool classifications decide which tools each admin may call through it.

Setup order on the gateway (`/admin/systems/btc_scheduler`):

1. Check this server: the gateway should find the registration, authorization and token endpoints, client authentication `none`, PKCE S256 and scope `scheduler`. Leave the OAuth application form empty.
2. Connect my account, as a BTC Scheduler admin. The gateway registers itself, exchanges the code and syncs the tools.
3. Classify each tool (super admin). Reads: `whoami`, `list_*`, `get_*`, `find_available_times`. Writes: `schedule_meeting`, `reschedule_booking`, `create_booking_page`, `update_booking_page`, `add_question`, `update_question`, `add_team_member`, `create_user`. Deletes: `cancel_booking`, `delete_booking_page`, `remove_question`, `set_questions`, `remove_team_member`, `update_user` (it can deactivate a user and revoke their sessions).
4. Enable the tools and the system, then grant access only to the people who are BTC Scheduler admins.

Notes:

- The gateway's response scanning redacts email addresses in tool results for everyone except super admins, unless the gateway owners add an exemption.
- Refresh tokens last 30 days from last use; a person idle longer reconnects.
- If `APP_BASE_URL` ever changes, update the gateway's upstream URL; everyone then reconnects.

## REST API

An admin creates an API key under **Settings > Integrations** (account menu > API keys and apps) and sends it as `Authorization: Bearer btc_pat_...`. Keys of users who are not admins are refused with 403 `admin_only`.

- **Behavior.** Keys are shown once, can expire, and act with the owner's current role. Each key is limited to 120 requests per minute.
- **Responses.** Results are wrapped in `{ "data": ... }`. Errors are `{ "error": { "code", "message", "details? } }` with the matching HTTP status.

| Method and path | Purpose |
|---|---|
| `GET /me` | User, role and capabilities |
| `GET /bookings`, `POST /bookings` | List bookings; schedule a meeting |
| `GET /bookings/{id}` | Booking with answers and history (`history[]`: `at`, `action`, `actor`, `actorLabel`, `via`, `changes`) |
| `POST /bookings/{id}/cancel`, `POST /bookings/{id}/reschedule` | Cancel; move to a new time |
| `GET /event-types`, `POST /event-types` | List; create a booking page |
| `GET`, `PATCH`, `DELETE /event-types/{id}` | Read, change or delete a booking page |
| `GET /event-types/{id}/slots` | Open times |
| `GET`, `POST`, `PUT /event-types/{id}/questions` | List, add, or replace questions |
| `PATCH`, `DELETE /event-types/{id}/questions/{key}` | Change or remove a question |
| `GET /teams`, `GET /teams/{id}` | Teams and members |
| `POST /teams/{id}/members`, `DELETE /teams/{id}/members/{memberId}` | Add or remove a member |
| `GET /users`, `POST /users`, `PATCH /users/{id}` | Directory; add a user (admin); change a user (admin) |
| `GET /audit` | Audit log (manager, admin) |
| `POST /import/calendly?apply=true` | Run the Calendly import from a snapshot body, up to 4 MB (admin). Dry run unless `apply=true`; a refused run returns 409. |

Example: schedule a meeting.

```bash
curl -X POST "$APP_BASE_URL/api/v1/bookings" \
  -H "Authorization: Bearer $BTC_API_KEY" -H "Content-Type: application/json" \
  -d '{"eventTypeId":"<id>","start":"2026-11-03T15:00:00Z","invitee":{"name":"Pat","email":"pat@example.com","timezone":"America/New_York"}}'
```

On booking pages that send merchant reminders by text (every page by default, including pages created with `POST /event-types` or `create_booking_page`), the invitee is texted only when the request includes `invitee.phone` and `invitee.smsConsent: true`. Send `smsConsent: true` only when the invitee agreed to receive reminder texts at that number. The same field applies to the MCP `schedule_meeting` tool. See [reminders.md](reminders.md#merchant-consent-for-text-messages).

## Request log and limits

- **Rate limits:** 120 requests per minute per API key on the REST API, and 240 per minute per token on the MCP server. Over the limit, the response is 429 with `Retry-After`.
- **Request log:** every authenticated request is written to `app.api_request_log` after the response is sent. Each entry records the user, the API key or OAuth app, the method, the route with identifiers replaced by `:id`, the JSON-RPC methods (for example `tools/call list_bookings`), the status and the duration. Request and response bodies, query strings and headers are never stored, and the client IP is stored only as a salted hash. Entries are deleted after 30 days.
- **Who sees it:** admins see their own last 25 requests on **Settings > Integrations** (account menu > API keys and apps) and the last 100 from everyone on **Admin > Integrations**.
- **Errors:** unexpected failures are also recorded in the error log (**Admin > Errors**).

## Code layout

```
src/lib/permissions.ts          roles and capabilities
src/server/oauth/               authorization server, tokens, metadata
src/server/api/context.ts       Caller, ApiError, asCaller (RLS and audit channel)
src/server/api/services/        bookings, booking pages and questions, teams, users, audit
src/server/api/token-auth.ts    bearer token authentication for REST and MCP (admins only)
src/server/api/http.ts          REST plumbing (API keys, rate limits, errors)
src/server/api/request-log.ts   request log for the REST API and MCP server
src/server/mcp/                 MCP protocol handler and tools
src/app/api/v1/                 REST routes
src/app/api/mcp/route.ts        MCP endpoint (also at /mcp)
src/app/oauth/authorize/        consent screen
src/app/.well-known/            OAuth discovery documents
```
