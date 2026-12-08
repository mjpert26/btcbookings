# Package G: Time off API, task list

Scope: spec section 5 (service, REST routes, MCP tools, `app.api_idempotency_keys`, audit with `via`
`api` or `mcp`, maintenance purge), plus the spec 15 time off tests. Contracts: C2
(`app.api_idempotency_keys`), C8 (`apiIdempotencyKey`, `requestHash`, `launchApiError`, the
time off route and service names), C9 (`TIME_OFF_TOOLS`, `timeOffPaths()`), C10 (`time_off.create`
and `time_off.delete`, never the note), C14 (`time_off.read_all`, `time_off.manage_all`).

Integration database: `btc_test_wp_g`. One commit per task; each task is ticked in the same commit.

- [x] **1. Time off core: `offset` and failure codes.** `listTimeOff` gains `offset`;
  `CreateTimeOffResult` failures gain `code` (`not_found`, `invalid`, `limit`). Files:
  `src/server/time-off/index.ts`. Tests: `tests/integration/time-off-api-core.test.ts` (offset pages
  soonest first; `not_found` for a missing and an inactive user; `invalid` with field errors;
  `limit` at 100 upcoming blocks). Spec 5.
- [x] **2. API schemas and block shape.** `listTimeOffSchema` (`userId?`, `limit` 1..200 default 50,
  `offset` 0..10000 default 0), `createTimeOffSchema` (strict; `YYYY-MM-DD`, `HH:MM`, note up to 200,
  `idempotencyKey` 8..200), `type TimeOffBlock` (`id, userId, userName, start, end, allDay, timezone,
  note, createdBy, createdAt`, ISO UTC). Files: `src/server/api/services/timeOff.ts`. Tests:
  `tests/unit/time-off-api-schemas.test.ts`. Spec 5.
- [ ] **3. `listTimeOffApi`.** `time_off.read_all`, runs as the caller under RLS (`asCaller`), blocks
  that have not ended, soonest first, `page: { limit, offset, hasMore }`, `userId` filter, notes only
  for callers with `time_off.manage_all` (as Admin > Time off). Files: `timeOff.ts`. Tests:
  `tests/integration/time-off-api-service.test.ts` (admin; manager without notes; agent, team admin and
  active host 403; an admin signed in as an agent has the agent's rights, 403; invalid query 400).
- [ ] **4. `createTimeOffApi` and `deleteTimeOffApi`.** `time_off.manage_all`; 201 body
  `{ block, overlappingBookings: [{ bookingId, start, end, inviteeName }], replayed: false }`; 400
  `invalid_request` with `details.fields` (schema and date rules); 404 `not_found` (user missing or
  inactive; unknown or malformed block id); 409 `time_off_limit`; audit `time_off.create` and
  `time_off.delete` with `via` `api` or `mcp` and without the note; nothing enqueued (no Salesforce,
  Slack, email or webhook job); privacy (no invitee contact details or Salesforce Ids in the answer).
  Files: `timeOff.ts`. Tests: `time-off-api-service.test.ts` (role checks as in task 3, for writes;
  manager 403).
- [ ] **5. Idempotency.** `app.api_idempotency_keys` (kind `time_off.create`, key
  `apiIdempotencyKey(callerUserId, key)`, `requestHash` of the body without the key): replay with the
  same body 200 `replayed: true` (one block, one audit entry); different body 409
  `idempotency_conflict`; replay after delete 409 `idempotency_key_used`; two callers with the same
  key do not collide; concurrent requests with one key create one block; a refused request stores no
  key; the row is written under the admin's RLS. Files: `timeOff.ts`. Tests:
  `tests/integration/time-off-api-idempotency.test.ts`. Spec 5.
- [ ] **6. REST routes.** `GET`, `POST /api/v1/time-off`; `DELETE /api/v1/time-off/{id}`. Files:
  `src/app/api/v1/time-off/route.ts`, `src/app/api/v1/time-off/[id]/route.ts`. Tests:
  `tests/integration/time-off-api-rest.test.ts` (statuses and bodies: `{ data, page }`, 201, replay 200,
  204, error shapes; keys of agents, team admins, active hosts and managers 403 `admin_only`; no key
  401; slots disappear on create and return on delete; answer keys exactly as spec 5).
- [ ] **7. MCP tools.** `list_time_off` (READ, `time_off.read_all`), `add_time_off` (WRITE,
  `time_off.manage_all`), `remove_time_off` (DESTRUCTIVE, `time_off.manage_all`). Files:
  `src/server/mcp/tools-time-off.ts`. Tests: `tests/unit/time-off-api-tools.test.ts` (names,
  annotations, capabilities, input schemas); `tests/integration/time-off-api-mcp.test.ts` (admin token
  end to end, audit `via` `mcp` without the note, replay through MCP, error results with codes,
  non-admin tokens 403 at the route, below the route agents and managers refused writes).
- [ ] **8. OpenAPI.** `timeOffPaths()`: `GET`/`POST /time-off`, `DELETE /time-off/{id}` from the same
  schemas. Files: `src/server/api/openapi-time-off.ts`. Tests: `tests/unit/time-off-api-openapi.test.ts`.
- [ ] **9. Maintenance purge.** The maintenance cron deletes `app.api_idempotency_keys` rows older than
  30 days; afterwards the key can be reused. Files: `src/app/api/cron/maintenance/route.ts`. Tests:
  `tests/integration/time-off-api-maintenance.test.ts`.
- [ ] **10. Internal e2e smoke.** REST create, list, replay, delete and replay after delete against the
  dev server (port 3107, database `btc_e2e_wp_g`) with an admin API key added by the spec. Files:
  `tests/e2e/time-off-api.internal.spec.ts`.
