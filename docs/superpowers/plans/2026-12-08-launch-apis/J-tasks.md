# Package J: lists and reporting (task list)

Scope: spec 6.6 (bookings list, admin reporting, team Distribution card), section 1 (rows "See
no-shows on a booking", "No-show report", "Team Distribution card counts"), A16 (record rows for
managers and admins only, by RLS), section 15 (bookings list, Distribution, report across DST, e2e
list filter and report page). Contracts used: C7 (`noShowFilterSql`, `noShowFilterSchema`,
`NO_SHOW_FILTERS`), C14 (`requireCapability("bookings.read_all")`), `launch-reasons.ts` labels,
`isLateAssignment()`. No migration, no job, no outbound call: every page here reads under the
viewer's RLS (`withSessionUser`) and writes nothing.

Each task is one test-first cycle and one commit. Tests run against `btc_test_wp_j`.

- [x] **1. Host column shows only current hosts.** Bookings list host aggregate keeps only
  `reassigned_at is null` rows. Files: `src/app/(app)/bookings/page.tsx`. Test (new)
  `tests/integration/bookings-no-show-list.test.ts`: after a swap the row lists the new host only;
  a collective booking still lists both active hosts. Spec 6.6, 15.

- [x] **2. `noShow` filter on the bookings list.** `noShow` select (Any no-show, Merchant no-show,
  Rep no-show, Rep no-show disputed, No no-show) in `filterSchema`, the where clause
  (`noShowFilterSql`) and `qs()`; "Rep no-show disputed" offered to and accepted from admins and
  managers only (dropped for others). Files: `src/app/(app)/bookings/page.tsx`. Tests in
  `bookings-no-show-list.test.ts`, per role and mode: admin and manager match record and notify rep
  rows; active host, page owner and team admin match notify rows only (record rows never match,
  `none` keeps them); unrelated agent sees nothing; admin signed in as the host gets the host's
  result; disputed option only for admins and managers; filter kept in pagination and tab links;
  cleared and undone rows never match. Spec 6.6, 6.1, A16, 1.

- [ ] **3. "No-show" badge next to the status.** Active rows visible under RLS (merchant, rep
  notify; rep record for managers and admins only, labelled as a shadow record); accessible name
  says which kind. Files: `src/app/(app)/bookings/page.tsx`. Tests in
  `bookings-no-show-list.test.ts`: badge per kind and role; no badge for undone or cleared rows; the
  host's and team admin's HTML never mentions a record-mode row; rendering enqueues no job and
  writes no audit entry. Spec 6.6, A16.

- [ ] **4. Primary host and team filters on the bookings list.** `host` (primary host, current
  row) and `team` query parameters so the report rows can link to the filtered list; shown as
  removable chips and kept by the filter form, `qs()` and pagination. RLS still limits the rows.
  Files: `src/app/(app)/bookings/page.tsx`. Tests in `bookings-no-show-list.test.ts`: host filter
  lists the primary host's bookings only (not a co-host's, not a reassigned-away host's); team
  filter; an agent filtering on another host sees only bookings RLS gives them; invalid values are
  ignored. Spec 6.6 ("Rows link to the filtered bookings list").

- [ ] **5. Report aggregation and date range (pure).** New `src/lib/no-show-report.ts`:
  `reportRange()` (viewer's zone, default last 30 days, inclusive days, swapped or invalid input
  handled), the per-booking fact type, `aggregateNoShowReport()` (per rep: meetings ended,
  evaluated, rep no-shows, shadow, open disputes, cleared, merchant no-shows, not evaluated by
  reason with `error` as `attempts_exhausted`, cancelled after the start, forced or late
  assignments via `isLateAssignment`, rate = active rep no-shows / (held + rep no-show outcomes),
  late actions; totals row). Test (new) `tests/unit/no-show-report-aggregate.test.ts`: each column,
  rate with zero evaluated, attribution order, sorting, range over the 2026-11-01 and 2027-03-14
  transitions. Spec 6.6, 6.3 (outcomes and reasons), 6.7.

- [ ] **6. Report loader.** New `src/server/no-shows/report.ts`: `loadNoShowReport(user, input)`
  refuses roles without `bookings.read_all`, parses input with Zod, runs one fact query under
  `withSessionUser` (bookings not imported, started in range, ended, confirmed or flagged or
  cancelled at or after the start; latest check; rep row; active merchant row; current primary
  host row; team filter) and returns the aggregate plus the team options. Test (new)
  `tests/integration/no-show-report-data.test.ts`: population (imported, rescheduled, cancelled
  before the start, not yet ended, out of range excluded), attribution, every column, team
  filter, DST range in New York versus a UTC viewer, refused for agents and team admins and for an
  admin signed in as an agent, nothing enqueued or audited. Spec 6.6, 1, 15.

- [ ] **7. `/admin/no-shows` page and nav item.** New `src/app/(app)/admin/no-shows/page.tsx`
  (outside the admin-only group; `requireCapability("bookings.read_all")`; date range and team
  filter; per-rep table with links to the filtered bookings list; read only, no actions). Nav item
  "No-shows" under People for admins and managers (`src/lib/nav.ts`, existing icon). Tests:
  `tests/unit/nav.test.ts` (admins, managers, agents; active item and breadcrumb); new
  `tests/integration/no-show-report-page.test.ts` (admin and manager see the table and links;
  manager page has no action buttons; agent, team admin and admin signed in as an agent are sent
  to `/dashboard?error=forbidden`; admin signed in as a manager sees it; no invitee names or
  emails, Salesforce Ids or Task Ids in the HTML). Spec 6.6, 1, 15 (nav item).

- [ ] **8. Team Distribution columns and fix.** New `src/server/teams/distribution.ts`
  (`loadTeamDistribution(tx, ...)`, primary-host join with `reassigned_at is null`, Merchant
  no-shows and Rep no-shows counts under the viewer's RLS); `src/app/(app)/teams/[id]/page.tsx`
  uses it and shows the two columns. Test (new)
  `tests/integration/bookings-no-show-distribution.test.ts`: a swapped booking counts once, for
  the new host; team admin counts merchant and notify rep rows only; admin, and a manager who is a
  team admin, count record rows too; admin signed in as the team admin gets the team admin's
  counts; an active member without team admin rights gets no Distribution card; page renders the
  columns. Spec 6.6, 1, 15.

- [ ] **9. Internal e2e.** New `tests/e2e/bookings-no-show.internal.spec.ts`: own rows in
  `beforeAll` (removed in `afterAll`); bookings list filter and badge for the admin; the team admin
  has no disputed option and no shadow row; report page for a manager (read only) and absent for
  an agent (nav and URL). Run once on port 3110 with `btc_e2e_wp_j`. Spec 15 (e2e).

- [ ] **10. Final checks.** `pnpm typecheck`, `pnpm lint`, `pnpm test:unit`, the integration files
  above; drop `btc_test_wp_j` and `btc_e2e_wp_j`; stop the dev server.

Outside J's files (reported, not edited): `tests/e2e/shell.internal.spec.ts` lists the sidebar
labels exactly and needs "No-shows" after "Time off" for admins and managers.
