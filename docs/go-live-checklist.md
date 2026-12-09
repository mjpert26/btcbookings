# BTC Scheduler go-live checklist (replacing Calendly)

| | |
|---|---|
| Status | Revision of 2026-12-09 for the owner's review. Updated for the launch APIs design (revision 3) and the owner's answers of 2026-12-08 (section 2). The features are built and merged on the release branch `launch-apis`. Nothing in this checklist has been run in production. |
| Release | One release: branch `ui-refresh` (9dbd167: new UI, admin-only API/MCP and booking pages, team visibility, merchant SMS default, all-day Outlook fix) plus the launch APIs (host swap, Salesforce Lead owner change on a per-page setting, Salesforce Lead link and lookup, time off API, merchant and rep no-shows, cancellation after the start restricted to admins), plus getting the existing Lead Create flow live (launch items B1 to B4). Deployed in two pushes on one evening. Every feature that writes to Salesforce or judges a rep is behind a switch that is off at deploy (section 1.3). |
| Production today | Commit 1958095 (2026-12-03), CI green. Supabase migration history ends at `20261203150000_impersonation_one_open_per_session`. |
| Production branch | `claude/eager-keller-4eqatt` (also the GitHub default branch). **A push to it deploys.** |
| Sources | `docs/runbook.md` (section "Launch APIs release"), `docs/PLAN.md`, `README.md`, `docs/api-and-mcp.md`, `docs/webhooks.md`, `docs/n8n-workflows.md`, `docs/salesforce-changes.md`, `docs/settings.md`, `docs/slack-setup.md`, `docs/calendly-import.md`, `docs/reminders.md`, `docs/twilio-toll-free-verification.md`, `docs/queue-slack-sync.md`; the launch APIs design `docs/superpowers/specs/2026-12-08-launch-apis-design.md`. Kept outside the repository: the launch-audit report (S1 to S14), the B4 plan, the Calendly cleanup plan and its corrections, and the research notes. |

## 0. How to read this checklist

**Who runs each step**

| Mark | Meaning |
|---|---|
| **C** | Claude can run it: code, tests, docs on a branch, and read-only checks (n8n workflows and executions, Salesforce SELECT, Resend, Supabase migration history, public URLs). |
| **C→M** | Claude prepares it (SQL, files, scripts, drafts, data-loader CSVs), Mike runs or approves it. |
| **M** | Mike only: production writes, deploys, consoles Claude cannot reach (Vercel returns 403 to Claude, Twilio, Cloudflare, Supabase SQL editor), n8n activation, Salesforce writes, messages to people, tests on his own phone and inbox. |
| **B** | Brian (IT: Entra, Microsoft 365). |
| **R** | Reps. |
| **OPS** | n8n host operator (only if an n8n environment change is needed; none is planned). |
| **SFA** | Salesforce administrator (flows, permissions). |

**Owners.** Launch owner and go/no-go decision: Mike. Named monitoring watcher on launch days: Mike, or a person Mike names (step 15.0).

**Time labels.** T-1 is the deploy evening. T0 is the first pilot day. Waves follow in section 16.

**Recommended calendar (for Mike to confirm).** Deploy on a Monday or Tuesday evening after 9 PM ET, never on a Friday. No new waves from Dec 23 to Jan 2. Renaissance Growth (the largest page) goes live after the holiday freeze. Calendly stays on until its last meeting (currently 2027-01-29) and the last imported booking have passed.

---

## 1. What ships, and the migration order

### 1.1 Contents

| Part | Status today | Notes |
|---|---|---|
| UI refresh and launch permissions (9dbd167) | Built and reviewed (not pushed to the production branch, no CI run on the release head yet) | Sidebar and quick search; Integrations, REST API and MCP admin-only; booking pages admin-only; agents see only their teams; merchant texts on by default; all-day Outlook events at local midnight (FB-04). |
| Host swap (web button, REST, MCP) | Built and merged on `launch-apis` | Admin on any booking; team admin on own team's pages to own team's members; live Outlook check; "Assign anyway" (web) and `force: true` (REST) with a reason; **MCP cannot force**; team admins cannot override time off or out of office; both hosts and the merchant are emailed; a swapped host is kept when the booking is rescheduled. |
| Salesforce Lead owner change on swap | Built and merged | Through the new signed n8n workflow "BTC Scheduler - SF Lead Actions" (`change_owner`). Only for pages with the per-page setting "Change the Salesforce Lead owner when the host changes" turned on (off by default) and the global switch `SF_LEAD_OWNER_SYNC`; an admin can re-sync a booking and override the "owned by someone else" guard for it. |
| Salesforce Lead link and lookup | Built and merged | `salesforceLeadId` on API bookings (stored in its own column and looked up at once); Lead Create matches by Lead Id only while `SF_LEAD_ID_MATCH` is on, after the Lead Create step 2 workflow passed its tests. |
| Time off API | Built and merged | Add, list, remove time off for a rep, same rules and audit as Admin > Time off; MCP tools `list_time_off`, `add_time_off`, `remove_time_off`. |
| Merchant and rep no-shows | Built and merged | Merchant: a host marks after the start (until 7 days after the end) or an admin at any time, and can undo. Rep: a system check 30 minutes after the scheduled end, behind `REP_NO_SHOW_MODE` (`off`, `record`, `notify`); booking page, list filter, report, API, webhooks, Slack DM, admin channel and a Salesforce Task through n8n only in `notify`. Disputes and admin clearing. |
| Cancellation after the start | Built and merged | Only admins can cancel a meeting once it has started, with a reason. Deleting or moving the Outlook event of a started meeting no longer cancels or flags the booking. |
| Salesforce job lane | Built and merged | The jobs that call n8n run on their own cron, `/api/cron/salesforce-jobs` (the ninth cron), behind two circuit breakers, so a slow n8n never delays confirmations. |
| Lead Create live (B1 to B4) | B1, B2 done; B3, B4 open | Live workflow `f53rD8OvnumcQXXU` is inactive, never ran, 36 nodes; the reviewed file has 50 (step 1); the `leadId` change makes 51 (step 2, section 4.4.7). Settings rows exist for 1 of 690 pages (2026-12-02). |

### 1.2 Migrations, in the order they must be applied

| # | File | When | Lock behaviour | How |
|---|---|---|---|---|
| 1 | `20261203170000_busy_blocks_all_day_local_midnight.sql` | Before or with the deploy | Row locks on all-day rows of `app.busy_blocks` only; idempotent | SQL editor, then `insert into public.app_migrations (name) values ('20261203170000_busy_blocks_all_day_local_midnight.sql');` |
| 2 | The eight launch migrations `20261209120000_sf_lead_link.sql`, `20261209120100_host_swap.sql`, `20261209120200_cancel_after_start.sql`, `20261209120300_no_shows.sql`, `20261209120400_webhook_no_show_events.sql`, `20261209120500_sf_jobs.sql`, `20261209120600_api_idempotency_keys.sql` and `20261209120700_launch_settings_keys.sql` | Before the feature code deploys | Additive, except the cancel guard (an older deployment gets an error for a host cancel after the start, which fails closed). Files that start with `set local lock_timeout = '3s'` run inside `begin; ... commit;`. The three `app.bookings` indexes are built first by hand with `create index concurrently if not exists` (outside a transaction); `bookings_sf_lead_id_requested_idx` needs the new column, so the two columns are added first. In `20261209120000`, `20261209120100` and `20261209120400`, `validate constraint` runs in the same transaction as `add constraint ... not valid`, so a table lock is held while the table is scanned (small tables; timings from the rehearsal, step 3.8). `20261209120700` must be applied before the deploy: without it, saving a switch in Admin > Settings fails. | SQL editor, one file at a time, each followed by its `app_migrations` insert. Exact statements: `docs/runbook.md` ("Applying the migrations of this release") |
| 3 | `20261203180000_merchant_sms_default.sql` | **After** the deploy | Brief `ACCESS EXCLUSIVE` on `app.event_types` (blocks page reads while waiting) | SQL editor wrapped in `begin; set local lock_timeout = '3s'; ... insert into public.app_migrations ...; commit;`. On a lock timeout nothing was applied: wait a minute and retry. |

Do not run `pnpm db:migrate` before the deploy: it would apply file 3 before file 2 (and without a lock timeout). `public.app_migrations` is the app's record. If a file is applied through Supabase `apply_migration` instead, still insert its `app_migrations` row (and the other way round), so the two histories agree.

### 1.3 Switches and the per-page setting

All are set in **Admin > Settings**, group "Salesforce owner sync and no-shows" (global admins), and take effect within about 30 seconds. Deploy values are the unset values. What each one stops and does not stop: `docs/runbook.md` ("Launch APIs release").

| Setting | Values | At deploy | Turned on |
|---|---|---|---|
| `REP_NO_SHOW_MODE` | `off`, `record`, `notify` | `off` | `record` on release night (step 5.12), after `REP_NO_SHOW_SINCE`; `notify` only after the owner reviews at least five business days of `record` results and Q7, Q9 and Q10 are answered (section 16) |
| `REP_NO_SHOW_SINCE` | ISO instant | empty | Set to the current time on release night, before the mode; required while the mode is not `off`; at most 24 hours in the past when saved |
| `REP_NO_SHOW_SF_TASK` | `on`, `off` | `on` | Matters in `notify` mode only; turn `off` if the partner Lead visibility check (4.3.7) finds partner access and the owner decides so (Q10) |
| `SF_LEAD_OWNER_SYNC` | `on`, `off` | `off` | Immediately before E7 (step 15.3); back off if E7 fails. Global kill switch; it is partial (Lead Create's shared writer still sets the owner on later lead jobs) |
| `SF_LEAD_ID_MATCH` | `on`, `off` | `off` | Only after Lead Create step 2 is applied and its tests and E13 pass, possibly days later (4.4.7). Off before Lead Create is ever restored from a backup |
| Per page: "Change the Salesforce Lead owner when the host changes" (`sync_owner_on_host_change`) | checkbox, Admin > Booking pages > page > Salesforce, shown when the owner is "Assigned host" | off | On the hidden test pages before E7. **The B4 pilot wave turns the checkbox on per page only after E7 and E12 pass**, then the waves. Leave it off in the template of Apply settings in bulk (with Replace existing settings the template overwrites it) |

There is no separate pilot list: owner sync needs owner mode `assigned_host` and the per-page setting, and rep checks need a Lead from Lead Create. Both come from the B4 settings rows, which are applied in waves (test pages, then pilot pages, then the rest). The waves are the scope.

---

## 2. Decisions needed before code freeze

These changed what gets built or tested. Each has a recommendation. The owner answered on 2026-12-08; the answers are applied below and summarised in the table that follows the decisions. **Q7, Q9 and Q10 are still open: they are needed before `notify`, not before code freeze or deploy.**

| # | Decision | Recommendation (default) | Why |
|---|---|---|---|
| D1 | Rep no-show rule | Rep acted if, between the meeting start and 30 minutes after its end, a non-integration user changed Lead **Status or Status Detail**, or the Lead converted, or `Meeting_No_Show_Date_Time__c` was stamped, or a merchant no-show was marked in BTC. A rep no-show is recorded only when the rep also owned the Lead at the start, the Lead still says "Meeting Booked", it carries this booking's meeting time and has no other open Leads or Contacts with the same email. Anything doubtful is "not evaluated", never a record. **Owner answer Q1: confirmed.** | In a 388-meeting sample, "Status unchanged" alone flags 63% of meetings, half of them merchant no-shows the rep recorded correctly in Status Detail. Status or Status Detail flags 31%. |
| D2 | Rep no-show rollout mode | Build a switch in Admin > Settings: `off` / `record` / `notify`. Launch in `record` (stored and visible to admins and in reports; no DM, no admin post, no Salesforce Task) for the pilot plus at least 5 business days, then `notify` after Mike reviews the results and the reps have been told the rule. **Owner answer Q2: confirmed** (the pilot plus five business days). `REP_NO_SHOW_SINCE` is required, and set to the release-night time, so turning the mode on never checks older meetings. | It counts against the rep; even the better rule flags 31%, and about half of those reps act later. |
| D3 | Salesforce already alerts missed meetings (flow `Run_Booked_Meeting_Verification_NEW`, 60 minutes after start: DM to Lead owner and team lead, post to a review channel) | Keep the Salesforce flow during `record` mode. **Owner answer Q2: decide with the Salesforce admin before `notify`.** Before `notify`, decide with the Salesforce admin: BTC replaces it for BTC meetings, or BTC records only and does not DM. | For a 30-minute meeting both fire at the same moment, with different rules. |
| D4 | Rep no-show undo and late updates | Admins can clear a rep no-show (audited, with a reason; the Salesforce Task is renamed "(cleared)"), and keep a disputed one. **Owner answer Q3: yes.** A rep update after the check does not clear it automatically. | Disputes need a path; automatic clearing hides lateness. |
| D5 | Bookings that cannot be evaluated (no Lead: page without Salesforce settings, `update_only` skipped, Lead on a Contact, deleted or merged Lead) | Record "not evaluated", never a rep no-show. | No data, no penalty. |
| D6 | Imported Calendly bookings | Excluded from host swap, Salesforce owner change and rep no-show checks. | They have no Lead in BTC, and a trigger drops all their jobs. |
| D7 | Owner change scope | A per-page setting: "Change the Salesforce Lead owner when the host changes" (off by default, admin-only), plus the global switch `SF_LEAD_OWNER_SYNC` as kill switch. Only on manual swaps (not on automatic queue reassignments); only pages with owner mode `assigned_host`; only when the Lead is owned by someone who has been a host of the booking, a queue or the integration user (an admin can override this guard for one booking with a reason); for collective bookings only when the swapped host is the primary host; read the owner back and show the result. | Avoids undoing a manager's manual reassignment (about 9% of Leads are reassigned by people after a meeting). **Owner answer Q4: replaced by the per-page setting; within it the guard stays.** |
| D8 | Move the open "Meeting Booked" Task to the new rep on a swap | Yes. | The rep's Salesforce activity list matches the booking. |
| D9 | Swap targets and hard blocks | Admin: any active user with a healthy Outlook connection. Team admin: active members of the page's team. Never overridable: no healthy Outlook connection, a BTC double booking, a started or ended booking, an imported booking. Overridable with "Assign anyway": Outlook busy, outside working hours (admins and team admins), and time off or out of office (**admins only**). Team admins cannot override time off or out of office, and see only "unavailable" without times. **MCP cannot force.** A swap to a rep whose Salesforce user is the parking owner `005Hp00000j5OGEIA2` proceeds; the owner sync is skipped with reason `parking_owner`, shown on the booking. | A target without Outlook cannot get the Teams link or the invitation. The parking owner is a Salesforce user that may not map to a BTC user, so the swap does not refuse it. |
| D10 | Swap notices to hosts | Always sent to both hosts (email and Slack), regardless of `notify_host_by_email`, like the Outlook failure email. The removed host's email carries no merchant contact details. | "Notify both hosts" was an owner decision. |
| D11 | Who marks a merchant no-show | The booking's active host(s) and admins (team admins and managers: no). | Matches the owner's wording. |
| D12 | Merchant no-show written to Salesforce | Not in this release. | Setting Status Detail "Meeting No Show" triggers Apten hand-off and partner automation; undo is hard. |
| D13 | Lead Id on an API booking that is not found or is converted | Skip with a visible reason (`lead_not_found`, `converted_lead`); never create a Lead. | Predictable. |
| D14 | Rep no-show Task | Subject "BTC Scheduler: Rep No-Show [<booking id>]", on the Lead only, Status Completed, owner the rep, no Call fields, booking reference and times only. | Avoids every Task-triggered Salesforce flow. |
| D15 | Page plan | Approve 149 KEEP, 36 REVIEW (default retire), 587 RETIRE; MERGE pages stay **active but unlisted** until their links are repointed, then turn off. | No redirect exists for merged slugs (they would 404); unlisted keeps old links working with no code. |
| D16 | Klendify lead mode | `match_or_create` with the partner duplicate check, after asking who disabled Route Decision in n8n. | The live n8n flow inserts a new Lead every time. |
| D17 | Home page (root URL) | Out of scope for this launch; do not advertise the root URL. | Lookup workflow inactive, token unset, privacy decision (SEC-UNAUTH-3) open. |
| D18 | Slack booking channel | Set `SLACK_BOOKINGS_CHANNEL` to the `#calendly-meetings` channel id before the pilot. | Calendly bookings already post there; app bookings would otherwise post nowhere. |
| D19 | Deploy in one push or two | Two pushes in the same window (A = 9dbd167, then B = launch features as a `--no-ff` merge). **Owner answer Q5: two pushes on the same evening.** | Gives a rollback target for each half (section 6). |
| D20 | Supabase point-in-time recovery | Turn it on for the launch month. | Without it, up to 24 hours of bookings can be lost on a restore. |
| D21 | Public GitHub repository | Make it private, or confirm public is intended and run a full-history secret scan before launch. | Still public today. |
| D22 | Who can use the API for the new features | The REST API and MCP stay admin-only for launch. Team admins and reps use the booking page buttons. | Widening the gate reopens a settled security decision. **Owner answer Q6: keep it admin-only.** |
| D23 | Rep no-show for forced or late assignments | A host who got the meeting by "Assign anyway", or by any reassignment less than 2 hours before the start, is not checked. | A late or forced assignment is not a fair test of the rep. **Owner answer Q8: yes, 2 hours.** |
| D24 | Cancelling after the start | Only admins can cancel a meeting once it has started, with a reason. Outlook deletions or moves of a started meeting no longer cancel or flag the booking. | A host could otherwise remove a booking from the rep no-show check. |
| D25 | Phasing | Everything ships in one release with 9dbd167, in two pushes. All switches are off at deploy and are turned on in the order of section 1.3. | **Owner answer (phasing): confirmed.** |

**Owner answers of 2026-12-08 and what is still open**

| # | Question | Status |
|---|---|---|
| Q1 | Count Lead Status only, or Status or Status Detail | Answered: Status or Status Detail (D1) |
| Q2 | `record` first, and the Salesforce missed-meeting alert | Answered: `record` for the pilot plus five business days. The Salesforce alert question is decided with the Salesforce admin before `notify` (D3) |
| Q3 | May admins clear a rep no-show | Answered: yes (D4) |
| Q4 | Owner change when someone who was never a host owns the Lead | Answered: replaced by the per-page setting; the guard stays inside it, with an admin override per booking (D7) |
| Q5 | One push or two | Answered: two pushes on the same evening (D19) |
| Q6 | API for reps and team admins | Answered: admin-only for launch (D22) |
| Q7 | A host marks the merchant no-show after BTC recorded a rep no-show: clear the rep record automatically, or wait for an admin | **OPEN.** Needed before `notify`. Until answered the record becomes "disputed" and waits for an admin. The follow-up read (late actions) in `record` mode gives the data to decide on |
| Q8 | Do not check a rep who got the meeting by Assign anyway or less than 2 hours before the start | Answered: yes, 2 hours (D23) |
| Q9 | A merchant with other open Leads or Contacts with the same email: record "not evaluated", or evaluate anyway once `notify` starts | **OPEN.** Needed before `notify`. Until answered such checks are "not evaluated"; the rate is measured in `record` mode |
| Q10 | If partner users can see some Leads, still write the rep no-show Task, or turn `REP_NO_SHOW_SF_TASK` off | **OPEN.** Needed before `notify`; decided after the partner Lead visibility check (4.3.7) |


---

## 3. Release readiness (engineering), T-5 to T-3

| # | Step | Who | Done when |
|---|---|---|---|
| 3.1 | The launch APIs are built on the release branch `launch-apis` (packages A to J, merged) following CLAUDE.md: Zod on every input, `withSessionUser` for signed-in requests, `service()` only for system work, `writeAudit` in the same transaction, side effects through `enqueue()`, new tables with RLS and grants, migrations additive. | C | Branch pushed (not the production branch) |
| 3.2 | The five switches in Admin > Settings (section 1.3) and the per-page setting: tested off, `record` and `notify`, and with `REP_NO_SHOW_SINCE` missing (the panel refuses the combination and the effective mode stays `off`). | C | Switches tested in every state; deploy values are the unset values |
| 3.3 | n8n files: `n8n/sf-lead-create.json` (step 1 is the reviewed 50-node file from before this release, commit `0def95a`; step 2 is the current 51-node file with `leadId`, `contract: 2`, Check Lead Contact and `matchedBy`); `n8n/sf-lead-actions.json` (`lead_status`, `change_owner`, `create_task`, `clear_task`; same Verify Signature, Token Broker, `Sforce-Auto-Assign: FALSE`, Redis idempotency, error workflow `Q3Ld5IrQCtGimErY`, success data not saved); `n8n/sf-lead-contact-count.json`. | C | Offline tests pass (3.5) |
| 3.4 | Unit and integration tests for every feature (list below). | C | All pass locally |
| 3.5 | Offline n8n tests: `tests/unit/n8n-sf-lead-workflow.test.ts` (Lead Id: valid, wrong prefix, not found, converted, contact mismatch with no write, replay with `matchedBy`; email path unchanged) and the `tests/unit/n8n-sf-lead-actions-*.test.ts` files (signature good/stale/bad/missing secret, per-action validation, SOQL escaping, every response branch, Subject never "Meeting Booked"). | C | Pass |
| 3.6 | Full suite on the release candidate: `pnpm typecheck && pnpm lint && pnpm test:unit && pnpm test:integration && pnpm test:e2e && pnpm test:e2e:internal` (the internal suite is not in CI; run it locally), plus `pnpm build`. | C | All green; logs kept |
| 3.7 | Rollback-compatibility test: build a database from **all** migrations including the new ones, then run the integration suites of 1958095 and of 9dbd167 against it. | C | Both pass (proves the older code runs on the new schema) |
| 3.8 | Migration rehearsal on a local Postgres 16 with production-like row counts (synthetic data, no production data): time each new migration (the three `validate constraint` files in particular: `20261209120000`, `20261209120100`, `20261209120400`), check its locks, confirm each runs twice without change, and record the timings in `docs/runbook.md`. | C | Timings recorded; no step over a few seconds |
| 3.9 | Security review of the new endpoints and tools (admin-only REST and MCP, RLS predicates, no Salesforce ids or contact details on public pages, manage pages or invitee emails, Slack text escaping). | C | Findings fixed or accepted by Mike |
| 3.10 | Code review of the whole release (features plus 9dbd167 merge). | C | Findings fixed |
| 3.11 | Push the release branch to GitHub (not the production branch) so CI runs. **First** Mike checks in Vercel that Preview deployments do not use the production `DATABASE_URL` (a branch push creates a preview). | M, then C | CI green on the release branch head |
| 3.12 | Docs updated: `docs/runbook.md` ("Launch APIs release": switches and their limits, migrations, order, "Salesforce not ready", rollback, host swap and re-sync, the Salesforce lane and breakers, no-shows, token-cache note), `docs/n8n-workflows.md` ("Host reassignments", Lead Actions contract, rollout in two steps), `docs/api-and-mcp.md`, `docs/webhooks.md`, `docs/audit-log.md`, `docs/settings.md`, `docs/salesforce-changes.md`, `docs/slack-setup.md`, `docs/slack-notes.md`, `docs/internal-ui.md`, `README.md`. Confluence pages (Agent quick start 692682753, Admin guide 692715521, go-live checklist 661913601) only after Mike confirms. | C (repo); C→M (Confluence) | Reviewed |
| 3.13 | Code freeze at T-2: after it, only launch fixes with a green CI run. | M | Announced |
| 3.14 | Pre-freeze SOQL run (spec 16.3): the exact `lead_status` queries (Lead, `LeadHistory` with `TYPEOF` and Owner, User, both counts) and the Task guard query on a `Testing__c` Lead, by read-only SOQL: `pnpm exec tsx scripts/n8n-sf-lead-actions-prefreeze-soql.ts --lead <Testing__c Lead Id> --run`. The offline tests assert the same strings. Before the n8n files are frozen. | C (read-only SOQL) | Every query runs; results match the offline tests |
| 3.15 | Read-only verification script `scripts/verify-launch-apis.ts` (spec 16.1: OpenAPI lists every new path, MCP lists the eight new tools with `reassign_booking_host` destructive and without `force`, Lead Id filter answers, `/api/cron/salesforce-jobs` answers 401 without the cron secret). It must be on the release candidate; run it with `DATABASE_URL` (read-only checks, one read-only transaction) and, for the HTTP checks, `BASE_URL` and `ADMIN_API_KEY` from the environment (the key is sent as a Bearer token and never printed): `DATABASE_URL=... BASE_URL=... ADMIN_API_KEY=... pnpm exec tsx scripts/verify-launch-apis.ts`. Without `BASE_URL` the HTTP checks print SKIP. It prints PASS, FAIL or SKIP per check and exits 1 when any check fails; migrations are read from `supabase_migrations.schema_migrations`. Details: [Verifying the release with the script](runbook.md#verifying-the-release-with-the-script). | C | Present on the release head; passes against the preview or production |

Tests the build must include (integration unless marked unit):

- **Host swap:** round robin, individual, collective primary and non-primary; flagged booking becomes confirmed; target busy in Outlook (live) refused, then forced; live check timeout falls back to cache; time off; BTC double booking refused even with force; target inactive or without Outlook refused; target previously on the booking; swap back and forth (unique keys, `outlook_delete_superseded`); started, ended and imported bookings refused; team admin limited to own team's pages and active members; agent, manager and page owner refused; MCP never forces; admin signed in as an agent refused; audit with actor, via and impersonator; `booking.reassigned` webhook once per swap; reminders moved; Teams link cleared only when the primary changes; emails to both hosts and the invitee; Slack post and DMs; Salesforce owner job deferred while a lead job runs; REST 409 shapes; MCP tools listed only for admins.
- **Reschedule after a swap:** the swapped host is kept on every reschedule path and its own availability decides the slots; the Lead owner after the reschedule is the swapped host.
- **Cancellation after the start:** a host, page owner and team admin are refused in the server action and by the database trigger; an admin needs a reason; REST and MCP answer 409 `reason_required`; the Outlook delta ignores deletes and moves of started meetings.
- **Salesforce lane:** a slow n8n does not delay an email job on the main worker; the breaker opens after five transient failures, pauses only its own workflow's kinds, uses no attempts while open and closes after a success; bulk retry applies the single-job refusals.
- **Owner sync chains:** A to B to C ends with C, also when the B job runs after the C swap or is in a retry backoff; a swap while the lead job is pending waits.
- **Webhooks:** existing endpoints keep their events; a team-limited endpoint cannot subscribe to the rep events (form and constraint) and never receives one; mark then undo before dispatch delivers two correct slim bodies.
- **Lead link:** `salesforceLeadId` 15 and 18 characters (stored as 18), wrong prefix rejected, public booking route ignores it, lookup filter, reschedule keeps the Lead Id, lead job targets the Lead instead of returning `already_has_lead`.
- **Owner change and Task jobs:** with an injected `fetch`: 200, 401 retried, 404 retried, 422 permanent, 503 retried, timeout; skipped `superseded`, `no_lead`, `owner_changed_elsewhere`.
- **Time off API:** add, list, remove; admin-only key; overlapping bookings listed; audit entries equal to Admin > Time off; slots disappear and return.
- **No-shows:** mark and undo permissions and timing; list filter (`bookings-filter.test.ts`); API filter and fields; webhook events and the widened check constraints (existing endpoints keep their events); rep no-show decision function (unit: each condition, reschedule, merchant no-show present, integration-user changes ignored, not found); check idempotency; cancelled, rescheduled and imported bookings skipped; Slack and admin alert text escaping (unit); switch modes.
- **Job registry:** every new job kind in `src/server/jobs/kinds.ts`, `registry.ts` and `tests/unit/job-registry.test.ts`.

---

## 4. Pre-deploy preparation, T-3 to T-1

### 4.1 Backups and rollback targets

| # | Step | Who | Done when |
|---|---|---|---|
| 4.1.1 | Supabase > Database > Backups: confirm the latest daily backup; turn on PITR (D20). | M | Backup time and PITR state in the launch ticket |
| 4.1.2 | Vercel > Deployments: record the current production deployment (commit 1958095) id and the previous good one. These are the rollback targets. Optionally approve Claude's team access in the MCP gateway so Claude can read deployments and logs. | M | Ids in the launch ticket |
| 4.1.3 | Export the live n8n workflows that will change: Lead Create `f53rD8OvnumcQXXU` (current 36-node version). | M (C can read and store a copy) | Backup file kept with the change record |
| 4.1.4 | Record Salesforce state used by the tests: none to change; Claude records counts only. | C | Noted |

### 4.2 Environment and configuration checks

| # | Step | Who | Done when |
|---|---|---|---|
| 4.2.1 | Admin > Settings: every key's source (Set here / From Vercel / Not set). Expected set: Resend, `EMAIL_FROM` on bigthinkcapital.com, Slack bot token, `SLACK_ADMIN_NOTIFY_CHANNEL`, `SLACK_HOST_DMS`, Twilio (3 keys), Turnstile (site and secret), `N8N_SIGNING_SECRET`, `SF_SYNC_SIGNING_SECRET`. Set `SLACK_BOOKINGS_CHANNEL` (D18). The group "Salesforce owner sync and no-shows" shows all five switches as Not set (the deploy values), and `N8N_LEAD_ACTION_WEBHOOK_PATH` is unset or the default `/webhook/btc-scheduler/lead-action`. | M | Screenshot in the launch ticket |
| 4.2.2 | Cloudflare Turnstile widget hostname list includes `book.bigthinkcapital.com`; Vercel `TURNSTILE_HOSTNAMES` unset or equal to it. | M | Confirmed |
| 4.2.3 | Entra: "Assignment required" on the enterprise app is off or covers every rep; app id equals `ENTRA_CLIENT_ID`; client secret expiry is not within 60 days. | B | Written confirmation |
| 4.2.4 | Resend: `bigthinkcapital.com` verified and sending (checked 2026-12-08: verified). Confirm the app's key is on this Resend account. | C (read), M (key) | Confirmed |
| 4.2.5 | Twilio: the toll-free number's webhook still `https://book.bigthinkcapital.com/api/sms/twilio`, not in a Messaging Service sender pool; update the toll-free verification's use case and samples to `docs/twilio-toll-free-verification.md` (open item). | M | Submitted |
| 4.2.6 | Technology Dashboard monitor "BTC Bookings": turn on `status_alerts` to an admin Slack channel. Invite the bot to `SLACK_ADMIN_NOTIFY_CHANNEL`: forced host changes, team admins assigning meetings to themselves and rep no-shows (in `notify`) are posted there. | M or B | A test alert arrives |
| 4.2.7 | Admin > Errors: resolve stale entries so new ones stand out. | M | Zero unresolved older than 24 hours |
| 4.2.8 | Company holidays as time off for every host (Dec 24, Dec 25, Jan 1) at Admin > Time off, or confirm reps use Outlook out-of-office. | M | Entered |
| 4.2.9 | GitHub: decide visibility (D21); if staying public, Claude runs a full-history secret scan. | M, C | Decision recorded |

### 4.3 Salesforce checks (read-only by Claude, changes by Mike or the Salesforce admin)

| # | Step | Who | Done when |
|---|---|---|---|
| 4.3.1 | The n8n integration user (`005Vy00000TpHNtIAN`) still holds permission set `VR_Owner_Change_Lead` (without it every owner change fails the validation rule `Ownership_Change_Not_Allowed_v2`). | C | Confirmed by SOQL |
| 4.3.2 | `Duplicate_Check_Settings__c.Active__c` is still false (if it is turned on, Lead Create inserts that match existing records fail, because the integration user lacks `Duplicate_Check_Bypass`). | C | Confirmed |
| 4.3.3 | Lead field history tracking still on for Status, Status Detail and Owner; the integration user can read `LeadHistory`. | C | Confirmed |
| 4.3.4 | D3 agreed with the Salesforce admin (missed-meeting flow). Needed before `notify`, not before deploy. | M, SFA | Recorded |
| 4.3.5 | Salesforce user mapping before those reps go live: compare the active BTC users with Salesforce users under both rules (the strict owner rule of `change_owner` and Lead Create's plain-email rule) with `pnpm exec tsx scripts/n8n-sf-lead-actions-prefreeze-soql.ts --run --users <file>`; list the unmatched, ambiguous and rule-dependent people (one rep's email differs between the two systems, nine app users are inactive in Salesforce, two company addresses belong to two active Salesforce users each, and one app user whose Salesforce account must be identified). Mike sets overrides at Admin > Users > More actions > Salesforce user… or fixes one side. | C (comparison), M (overrides) | Every E-test host and pilot rep resolves to exactly one Salesforce user, or has an override |
| 4.3.6 | Go-live metadata checks by read-only SOQL (`--go-live` of the same script): `FieldDefinition` shows `IsFieldHistoryTracked = true` for Lead `Status`, `csbs__Status_Detail__c` and `Owner`; the integration user keeps `VR_Owner_Change_Lead`; `Duplicate_Check_Settings__c.Active__c` is false; the user Ids the workflow names exist. (Extends 4.3.1 to 4.3.3.) | C | Confirmed |
| 4.3.7 | **Partner Lead visibility check** (a no-show Task's visibility follows its Lead): partner role ids (`SELECT Id FROM UserRole WHERE PortalType = 'Partner'`); their groups (`SELECT Id FROM Group WHERE RelatedId IN (<role ids>)`); public groups that contain them (`SELECT GroupId FROM GroupMember WHERE UserOrGroupId IN (<role groups>)`); then `SELECT COUNT() FROM LeadShare WHERE UserOrGroupId IN (<all those groups>)` and the same with active `PowerPartner` user ids (counts only). Any row: the owner decides Q10 (Task on or off) before `notify`. | C (read-only SOQL), M (decision) | Counts recorded; Q10 answered before `notify` |
| 4.3.8 | **E-test host mapping under both rules.** Confirm which Salesforce user each E-test host (Mike, Host B, Host C) resolves to under the strict rule and Lead Create's plain-email rule. Use hosts with an unambiguous address for E7 and E12. | C (SOQL) | Each host resolves to one user under both rules |

### 4.4 n8n preparation (do this on T-2 evening, separate from the deploy; nothing is activated until release night)

The live Lead Create is inactive, so updating it changes nothing for production until pages have Salesforce settings. The app retries a 404 from an inactive workflow on the lead schedule.

| # | Step | Who | Done when |
|---|---|---|---|
| 4.4.1 | **Lead Create step 1 (task #19).** Back up, then update Lead Create **in place** (keep id `f53rD8OvnumcQXXU`; never Import from File) from the reviewed 50-node file as it is (`git show 0def95a:n8n/sf-lead-create.json`; no `leadId` support), as in `docs/n8n-workflows.md` "Updating the live workflow" steps 1 to 4: eight Redis nodes on credential `4i3m00SkLAc8SzwE`, Get SF Token calls `7wen5ULQg7DBlCvC`, Write Meeting Booked calls `yVjvBOx5E3Zc36rX`, settings as in the file, the only workflow on path `btc-scheduler/lead`. | C→M | Checked in the editor |
| 4.4.2 | Import "BTC Scheduler - SF Lead Contact Count" and then "BTC Scheduler - SF Lead Actions" in the **same project** as the Token Broker (caller policy `workflowsFromSameOwner`), folder "book.bigthinkcapital.com", **inactive**; put the sub-workflow's id in the Count Other Records node (placeholder `REPLACE_WITH_SF_LEAD_CONTACT_COUNT_ID`). Settings: error workflow `Q3Ld5IrQCtGimErY`, success data not saved, `saveDataErrorExecution: all` for Lead Actions during the pilot (review once `notify` is stable), `none` for the sub-workflow and for Lead Create. It reuses `BTC_SCHEDULER_N8N_SIGNING_SECRET`, already on the containers, so no restart. | C→M | Present, inactive |
| 4.4.3 | Test through the webhook-test URLs with a marked test Lead (`Testing__c = true`, company "BTC Scheduler Test"): Lead Create step 1 `created`, replay `existing`, tamper 401, `match_or_create` updated with note, Task and log row, `update_only` skipped; Lead Actions `lead_status` (values, actors and `owner.atStart` match Salesforce; the sub-workflow keeps no execution data), `change_owner` to a test rep and back (two Owner history rows by the integration user, owner read back, Task moved, replay `replayed: true`, a guard mismatch is `owner_changed_elsewhere` and not stored), `create_task` twice with the same key and once with the Redis key deleted (one Task: `created`, `replayed`, `existing`; no missed-meeting Slack message and no Lead Auto Notes callout), `clear_task` (then `create_task` with the key deleted answers `existing` with `cleared: true`), tampered signature and stale timestamp 401. | C→M (Claude prepares signed bodies; Mike runs, because they write to Salesforce) | All expected answers |
| 4.4.4 | Clean up: delete the test Leads, notes, Tasks, `Lead_Log_Detail__c` rows, and the Redis keys `btc-scheduler:lead:<id>`, `btc-scheduler:lead-action:<key>`, `btc-scheduler:partner-check:<id>`, `btc-scheduler:lead-log:<id>`. | M (OPS for Redis if needed) | Nothing left; Claude confirms by SOQL |
| 4.4.5 | **Do not activate yet.** Activation of Lead Create (step 1) and Lead Actions happens on release night (step 5.11a), so the lane's jobs and the breakers see a consistent state. Keep every Calendly n8n flow active. Until activation, lead jobs for the few pages with settings fail with 404 and pause behind the breaker without using attempts. | M | Both still inactive; Claude confirms |
| 4.4.6 | Review the execution-data settings: Lead Create and the sub-workflow keep none (they carry invitee data); Lead Actions keeps error executions during the pilot (its data is Ids, picklist values, times and employee emails only). | M | Decided |
| 4.4.7 | **Lead Create step 2 (task #19b, the `leadId` change), later and separately approved.** New backup, then replace in place from the current 51-node `n8n/sf-lead-create.json`; test on the webhook-test URL with a `Testing__c` Lead: `leadId` of the test Lead gives `updated` with `matchedBy: lead_id`; an unknown Id gives `lead_id_not_found`; a Lead with a different email gives `lead_contact_mismatch` and **no write of any kind**; a timeout followed by a replay is accepted. Then E13. Only then turn `SF_LEAD_ID_MATCH` on. If the live workflow is ever restored from a backup, turn `SF_LEAD_ID_MATCH` off first; after any wrong answer to a `leadId` request, delete that booking's Redis key `btc-scheduler:lead:<bookingId>` before a retry. | C→M | Tests pass; E13 passes; switch on |

### 4.5 Booking page preparation

| # | Step | Who | Done when |
|---|---|---|---|
| 4.5.1 | Create the hidden test setup (section 8.1). | M | Pages active and unlisted |
| 4.5.2 | Salesforce settings (B4): on release night, the hidden test pages only (8.1.5). After E7 and E12 pass: the pilot reps' KEEP pages and Mike's live pages (**Admin > Lead routing > Apply settings in bulk**: `update_only`, owner `assigned_host`, no ISO, from the B4 plan; leave "Change the Salesforce Lead owner when the host changes" off in the template), then the per-page checkbox on pilot pages only, then waves. | C→M | Lead routing shows 0 pilot pages "without Salesforce settings"; the checkbox is on only where intended (Lead routing lists it) |
| 4.5.3 | Re-import from Calendly at T-1 (section 9). | C→M | Applied |
| 4.5.4 | Draft the rep announcement and pilot briefing (section 14). | C→M | Approved by Mike |

---

## 5. Deploy window (T-1 evening, after 9 PM ET)

**Gate A: go/no-go to deploy (T-1, 18:00 ET).** Mike decides. All must be true:

- [ ] Section 2 decisions recorded (or defaults accepted).
- [ ] Section 3 complete: CI green on the release head, local full suite including internal e2e, rollback-compatibility test, migration rehearsal, security and code review closed.
- [ ] 4.1 backups and rollback targets recorded; PITR decided.
- [ ] 4.2 and 4.3 checks done; 4.4 n8n updated and tested (inactive; activation is step 5.11a).
- [ ] All five switches are unset or off (section 1.3), and Lead Actions is inactive.
- [ ] The eight launch migrations, the hand-built indexes and the rehearsal timings are ready (section 1.2, `docs/runbook.md`).
- [ ] No open production incident; Admin > Errors clean.
- [ ] Mike available for the window and the next morning.

| Time (ET) | # | Step | Who | Check |
|---|---|---|---|---|
| 20:45 | 5.1 | Read-only pre-checks: n8n states, Supabase migration list, CI status of the release commits, Salesforce permission checks (4.3.1 to 4.3.3 and 4.3.6), the verification script (3.15) and the read-only SQL of Appendix A. | C | Report posted to Mike |
| 21:00 | 5.2 | Note the latest backup or PITR time. | M | Recorded |
| 21:05 | 5.3 | Apply migration `20261203170000` in the SQL editor, then its `app_migrations` row. | C→M | Row present |
| 21:10 | 5.4 | Build the `app.bookings` indexes by hand, each statement alone: first add the columns `sf_lead_id_requested` and `sf_lead_matched_by` inside `begin; set local lock_timeout = '3s'; ... commit;`, then `create index concurrently if not exists` for `bookings_sf_lead_id_idx`, `bookings_sf_lead_id_requested_idx` and `bookings_end_check_idx` (statements in `docs/runbook.md`). On failure: `drop index concurrently app.<name>;` and run again. | C→M | The three indexes are valid (`indisvalid`) |
| 21:15 | 5.5 | Apply the eight launch migrations `20261209120000` to `20261209120700`, in order, one by one, each inside `begin; ... commit;` (they start with `set local lock_timeout = '3s'`) and each followed by its `app_migrations` row. A lock timeout applied nothing: wait a minute and retry. | C→M | `select name from public.app_migrations order by name desc limit 12;` lists them; RLS is on for the five new tables; the trigger `bookings_guard_cancel_after_start` exists |
| 21:25 | 5.6 | **Push A:** fast-forward the production branch to 9dbd167. | M (or C with Mike's explicit go) | Vercel deployment READY on 9dbd167 |
| 21:35 | 5.7 | Quick checks on A: public page of Mike returns 200 with times; `/login` redirects to Microsoft with `redirect_uri=https://book.bigthinkcapital.com/api/auth/callback`; Admin pages load; sidebar shows; an agent view via Sign in as loads. | C (URLs), M (signed-in) | Pass |
| 21:45 | 5.8 | **Push B:** `--no-ff` merge of the launch-features branch onto the production branch. | M (or C with go) | Vercel deployment READY on the merge commit |
| 21:55 | 5.9 | Vercel > Project > Settings > Cron Jobs lists the **nine** crons of `vercel.json`, including `/api/cron/salesforce-jobs`. | M | Listed |
| 22:00 | 5.10 | Apply `20261203180000_merchant_sms_default.sql` with the lock-timeout wrapper; then `select count(*) from app.event_types where not ('sms' = any(merchant_reminder_channels));` returns 0. | C→M | 0 |
| 22:10 | 5.11 | Admin > Settings test buttons (S1): Send test email, Slack Check token, Turnstile Check secret key, Send test text to Mike's phone. `settings.test` rows in Admin > Audit log. | M | All pass |
| 22:12 | 5.11a | **Release-night Salesforce steps.** Activate Lead Create (step 1) and then Lead Actions (4.4.5); keep every Calendly flow active. Apply Salesforce settings (B4) on the hidden test pages only (8.1.5); no real page gets them tonight. | M (C confirms) | Both active; no pilot page has Salesforce settings |
| 22:20 | 5.12 | Feature switches: set `REP_NO_SHOW_SINCE` to the current time (ISO, UTC), then `REP_NO_SHOW_MODE` to `record` (it reads Salesforce only; nothing is sent to reps, Slack, Salesforce or webhooks). **`SF_LEAD_OWNER_SYNC` stays off** and so does `SF_LEAD_ID_MATCH`. | M | Set; the panel shows `record` with the start time |
| 22:25 | 5.13 | A first booking on the hidden test page (E1) to prove the whole chain before going to bed: confirmation email, Outlook event with Teams link, Slack post and DM, Salesforce lead job `succeeded`. | M | Pass, or roll back (section 6) |
| 22:45 | 5.14 | End-of-night check: jobs, errors, n8n executions, Vercel errors, the breaker state (`select name, consecutive_failures, open_until from app.circuit_breakers;` and the Admin overview), `/api/cron/salesforce-jobs` invocations. | C (reads), M (Vercel) | Clean |

If any step from 5.3 to 5.13 fails and cannot be fixed within 30 minutes: roll back (section 6) and decide the next window.

---

## 5A. If Salesforce is not ready

If Lead Create (B3) or Lead Actions is not tested and active by release night, or the Salesforce checks of 4.3 fail, the release goes ahead without them. Mike decides at Gate A or at 22:12.

- Lead Create and Lead Actions stay **inactive**, and the three switches stay **off**: `SF_LEAD_OWNER_SYNC`, `SF_LEAD_ID_MATCH` and `REP_NO_SHOW_MODE` (unset is off). No page gets Salesforce settings beyond the few that exist.
- **The release still delivers:** the new UI, the admin-only API and MCP, permissions, the SMS default, the all-day fix, host swaps (Outlook, emails, Slack, reminders, audit and webhooks; the owner sync answers `not_applicable: disabled`), reschedules that keep swapped hosts, the cancellation-after-start rule, merchant no-shows, the time off API, and Lead Id storage and lookup.
- **It does not deliver:** Lead Create, the owner sync, Lead Id matching or rep no-shows (the mode is `off`; in `record` every check would be `not_evaluated: no_lead`).
- Lead jobs of the few pages with settings pause behind the `n8n_lead_create` breaker without using attempts. After Lead Create is activated, retry the dead ones in bulk (Admin > Salesforce jobs > Retry dead jobs in bulk).
- Skip E1's Salesforce checks, E4's Salesforce line, E7's owner checks, E12 and E13; run the rest. The rep announcement must not mention rep no-shows, and the owner-change wording is left out.
- Later, when Salesforce is ready: do 4.4.1 to 4.4.3 and 4.4.5 in a quiet window, then the order of section 1.3 and 15.3.

---


## 6. Rollback

**Decision:** Mike. **Triggers** (from the runbook, plus the new features):

- public bookings failing (`verification_failed` or 5xx on `/api/public/book`);
- confirmation emails not delivered;
- Outlook events not created for more than 30 minutes;
- Salesforce lead jobs failing for more than an hour;
- data corruption;
- **new:** Salesforce owner changes or Tasks written to the wrong Lead or rep; rep no-shows recorded wrongly in bulk; host swap leaving bookings without a host or event; an open circuit breaker that does not close.

Use the smallest level that removes the problem.

| Level | When | Action | Who | Notes |
|---|---|---|---|---|
| 0. Feature switch | One new feature misbehaves | `REP_NO_SHOW_MODE` `off` (or `record`); `REP_NO_SHOW_SF_TASK` `off`; `SF_LEAD_OWNER_SYNC` `off` (Admin > Settings, about 30 seconds); `SF_LEAD_ID_MATCH` `off`; the per-page setting off for one page; or, as a last resort, deactivate n8n "SF Lead Actions" (jobs pause behind the breaker and resume when it is active again). | M | No deploy. Fix forward. Limits: `SF_LEAD_OWNER_SYNC` is partial (Lead Create's shared writer still sets the owner on later lead jobs); a rep no-show admin channel post that is already queued is still posted, because it is a generic admin alert job; queued DMs and Tasks stop. |
| 1. Page or rep | One rep or team has a problem | **Pause** on the row in Admin > Import (audited). Point that rep's Salesforce link back to Calendly. | M | Invitees on a paused page can cancel but not reschedule; the rep handles reschedules by hand. |
| 2a. Application, features | A regression in the launch features | Vercel **Instant Rollback** to deployment A (9dbd167). Then `git revert -m 1 <merge B>` on the production branch, CI green, deploy, and **Promote** it (after an Instant Rollback new deployments get no traffic until promoted). | M (C prepares the revert) | Jobs of new kinds (`sf_lead_owner_sync`, `rep_no_show_check`, `rep_no_show_followup`, `sf_rep_no_show_task`) stay pending until a deployment that knows them is promoted; the older deployment has no `/api/cron/salesforce-jobs`, and `sf_lead_create` runs in its main worker as before. API bookings made with a Lead Id during the rollback are matched by email (as with the switch off); after a re-promote list them with the query in `docs/runbook.md` for review, and re-send nothing automatically. |
| 2b. Application, whole release | A regression in the UI refresh or permissions | Instant Rollback to the 1958095 deployment. | M | Reopens booking page editing to agents and the API to any non-admin key that still exists (check Admin > Integrations first); FB-04 all-day bug returns. Data stays valid (schema additive; SMS channels stay on and old code honours them). |
| 3. Data | Data loss or corruption | Restore per `docs/runbook.md` "Restore" (stop crons, export, restore, reconcile, check the outbox before re-enabling crons). | M | Emails, Outlook events, texts and Salesforce writes already made cannot be undone. |
| 4. Full fallback | The launch must be reversed | **Pause everything** in Admin > Import, point every Salesforce user link back to Calendly, tell the reps. | M | Calendly and its n8n flows stay active throughout, so Calendly keeps working. Bookings made in BTC Scheduler stay valid and must be honoured. |

Rules:

- Never roll back to a deployment built before 2026-11-12 (wrong `APP_BASE_URL`; every booking from `book.bigthinkcapital.com` fails with 403).
- Migrations stay in place on any rollback; they are additive and were proven with the older code (3.7). Do not drop the new tables.
- Do not subscribe webhook endpoints to the new event names until the rollback window closes (older code validates the event list on Admin > Webhooks).
- n8n rollback: deactivate Lead Actions; for Lead Create, put the exported backup back in place (`docs/n8n-workflows.md` step 7). The app needs no change.
- The cancel guard stays in place on a rollback. Older code shows an error for a host cancel after the start, which fails closed.
- Turn `SF_LEAD_ID_MATCH` off before Lead Create is restored from a backup (the older workflow ignores `leadId`).
- Salesforce data rollback: list affected Leads from the job results (Admin > Salesforce jobs); Mike reverts owners by hand or swaps the booking back; delete or close wrong rep no-show Tasks.
- After any rollback or promote, check Project > Settings > Cron Jobs.

---

## 7. Production verification by role

Run after the deploy, before the pilot (T0 08:00). Mike uses his own account for admin and **Admin > Users > Sign in as** for the others (60 minutes, banner, every change audited as "Mike as <person>"). Sign in as works only for active agents and managers, never admins.

Accounts needed (Mike names them): one manager; one team admin (use volunteer Host B as team admin of the test team, section 8.1; remove afterwards); one agent (a pilot rep, with permission).

| Role | Must work | Must be refused or hidden | Who |
|---|---|---|---|
| **Admin** (Mike) | Sidebar with admin sections; Booking pages create and edit; Admin > Settings, Integrations, own API key; Change host on any booking with live Outlook check and Assign anyway (reason required); Re-sync Salesforce owner; mark and undo a merchant no-show at any time; Clear and Keep a rep no-show; cancel a started meeting with a reason; bookings list no-show filter; Admin > No-shows; Admin > Users > Salesforce user…; Admin > Salesforce jobs retry; time off API with an admin key; MCP lists the eight new tools; Sign in as. | n/a | M (C runs API and MCP checks if given a key through the gateway) |
| **Manager** (Sign in as) | Reads all bookings, all booking pages as read-only cards, all teams, audit log, Admin > Time off (read), Admin > No-shows (read only), all rep no-show rows including `record` mode. | No Change host button; no merchant no-show button on bookings they do not host; no Clear or Keep; no cancel after the start; no `booking_swap` audit entries (admin-only); editor URLs return "Only admins can create or change booking pages."; no Integrations, API keys or MCP. | M |
| **Team admin** (Sign in as Host B) | Sees the test team; manages its members; Change host on a booking of the test team's page, with only active team members offered; Assign anyway for Outlook busy or working hours after a conflict. | No Change host on a personal page booking or on another team's page; cannot pick a non-member; cannot override time off or out of office (sees "unavailable" without times); booking pages read-only; no rep no-show rows in `record` mode. | M |
| **Agent** (Sign in as a pilot rep) | Own bookings only; Booking pages as read-only cards (own pages and pages of teams where active); Teams shows only own teams; merchant no-show mark and undo on an own booking after its start; rep no-show shown on own booking only in `notify` mode. | Merchant no-show before the start; Change host; cancel after the start; other reps' bookings; rep no-show rows in `record` mode; admin pages; Integrations, API and MCP. | M |
| **Signed in as** (any) | Banner with minutes left; Return to admin; Admin > Audit log shows "Mike as <person>" for each change; `user.impersonate` start and end rows. | Connect, reconnect or disconnect Outlook; admin-only pages and actions. | M |
| **API** | Admin key: new endpoints answer (swap, host availability, merchant and rep no-show, Lead Id lookup, time off); MCP lists the eight new tools. | A key owned by a non-admin: `admin_only` on every request. MCP `reassign_booking_host` never forces. | C→M |

---

## 8. End-to-end tests on hidden test pages (production)

Every test creates real data or sends real messages. Run them only with Mike's go, on the final deployment, from a phone **off the office Wi-Fi** (per-IP limits are shared across the office), in a private browser window. Mike acts as the invitee with a personal email address and his mobile.

### 8.1 Setup (T-1 or before)

| # | Item | Who |
|---|---|---|
| 8.1.1 | Volunteer **Host B** (and **Host C** for the collective test): signed in, healthy Outlook, Slack account with the same email, active Salesforce user. Ask them first; their calendars receive test meetings. | M |
| 8.1.2 | Team "BTC Launch Test" with Mike and Host B as active members (Host C too); Host B as team admin for the role tests. | M |
| 8.1.3 | Three pages, all **unlisted** (`is_listed` off), 15 minutes, Microsoft Teams, minimum notice 0, booking window 7 days: **P-A** personal (owner Mike) with a Spanish variant (Spanish name, description and question labels); **P-B** team round robin (Mike, Host B); **P-C** team collective (Mike and Host B required). | M |
| 8.1.4 | Reminders on all three: merchant Email and Text at 30 and 15 minutes; agent Slack at 5 minutes. | M |
| 8.1.5 | Salesforce settings on all three test pages (and only these, until E7 and E12 pass): create on, `match_or_create`, owner `assigned_host`, no ISO, static value `Testing__c = true`, and **"Change the Salesforce Lead owner when the host changes" on**. Set on release night (step 5.11a). | M |
| 8.1.6 | A temporary webhook endpoint on company infrastructure (for example a Mike-owned n8n test workflow that answers 200), subscribed to the four existing events, and to the four no-show events **only for E11, E12 and E24 and only until it is deleted the same day (8.3.4)**: no permanent endpoint subscribes to the new events until the rollback window closes (older code rejects them). Do not use a third-party request bin (payloads carry invitee details). | C→M |
| 8.1.7 | Test invitee: name "TEST BTC Scheduler Smoke - delete", company "BTC Scheduler Test", Mike's personal email and mobile, SMS consent ticked. | M |

After **every** test: the booking's jobs all `succeeded` (or skipped for a stated reason), email jobs `sent:true` with a provider id, no new Admin > Errors entries. Claude checks n8n executions, Salesforce records (SOQL) and Resend after each test.

### 8.2 Test cases

| # | Test | Steps | Expected | Who |
|---|---|---|---|---|
| E1 | English booking (personal) | Book P-A at the next slot, complete Turnstile. | Lands on `/b/<token>?new=1`. Within a minute: confirmation email with time zone line, manage link and `invite.ics`, Reply-To = Mike; Outlook event with Teams link and the invitee as attendee; Outlook invitation to the invitee; SMS consent box was shown; Slack post in the bookings channel and DM to Mike; `sf_lead_create` succeeded and a `Testing__c` Lead created with owner Mike, Status "Working - Contacted", Status Detail "Meeting Booked", Meeting Booked fields, a Task and a note; webhook `booking.created` delivered. | M runs; C verifies Salesforce, n8n, Resend |
| E2 | Spanish booking | Book `/mike-perticone/<P-A slug>/es`. | Page, errors, confirmation page, email, `.ics`, time zone line and text in Spanish; the Lead is updated (same email), not duplicated. | M; C |
| E3 | Reminders, texts, STOP and START | Book P-A 40 to 60 minutes ahead with consent. When the 30-minute text arrives, reply STOP; then START. | 30- and 15-minute emails and texts on time with the manage link and no Teams link in the text; Slack DM 5 minutes before; STOP adds a row to `app.sms_opt_outs` and the 15-minute text is not sent (skipped) if STOP came first; START removes the row. Twilio log shows delivered. | M; C checks jobs |
| E4 | Reschedule | From the E1 email, Reschedule to a new time. | New `/b/` link; old link says rescheduled; "updated" email; Outlook event moved (note whether Outlook sends a cancel plus a new invite); reminders moved; consent copied; Salesforce: "Meeting Booked - Rescheduled" note on the same Lead, no new Lead; webhook `booking.rescheduled`. | M; C |
| E5 | Cancel | From the newest manage link, Cancel with a reason. | Cancellation email with "book again" link and no manage link; Outlook event removed and invitee gets the Outlook cancellation; pending reminder jobs dead "booking cancelled"; Slack cancelled post; webhook `booking.cancelled`. | M; C |
| E6 | Team round robin | Book P-B twice with two invitee emails (Mike's personal and a second test address). | Two different hosts when both are free; the page never lists members; Outlook event on the assigned host's calendar; Lead owner = assigned host; no host without a healthy calendar is offered. | M; C |
| E7 | Host swap, free target (web) | **Immediately before:** turn `SF_LEAD_OWNER_SYNC` on (only the test pages have Salesforce settings and the per-page setting, so no real Lead can change owner); if E7 fails, turn it off again. As admin, on a P-B booking hosted by Mike: Change host to Host B (free). | Live Outlook check says free; booking shows Host B; Mike shown as removed. Merchant email names the new rep and the new Teams link; Outlook: Mike's event removed, Host B's event with a new Teams link, merchant gets the new invitation; emails and Slack messages to **both** hosts; Slack channel notice; host reminders moved (Mike's dead "host removed", Host B's pending); audit `booking.reassign` with `manual: true`; webhook `booking.reassigned`; Salesforce: owner job `succeeded`, Lead owner = Host B (read back), open "Meeting Booked" Task moved (D8), audit `booking.salesforce_owner`. | M; C verifies Salesforce LeadHistory |
| E8 | Host swap with conflict, Assign anyway | Host B creates an Outlook busy event over a P-B booking's time; admin tries Change host to Host B, then Assign anyway (with a reason). Then try a target who already has a BTC booking at that time. Then add time off for Host B over a booking and, as team admin (Sign in as Host B's team), try to override it. | First attempt refused with the conflict reasons and nothing changed; Assign anyway succeeds, the booking history shows `forced` and the collapsed conflict kinds, the reason and times are only in the admin-only `booking_swap.detail` entry, and the admin channel gets a post (no reason text). The BTC double booking is refused even with Assign anyway. A team admin cannot override time off or out of office. | M |
| E9 | Host swap by API, collective | With an admin key: `force: true` swap (with a reason) on a P-B booking; on a P-C booking swap named host Host B to Host C (`fromUserId`); call once without `fromUserId`; repeat a call with the same `idempotencyKey`. | 200 with the booking; collective: Host C replaces Host B, primary event updated with the new attendee, Teams link unchanged; missing `fromUserId` gives 400 `from_required`; the repeat returns `replayed: true` and swaps nothing; 409 shapes as documented. MCP `reassign_booking_host` behaves the same for an admin token but **cannot force** (`host_unavailable` with `canForce: false`). | C→M |
| E10 | Team admin swap scope | Sign in as Host B (team admin of the test team). | Change host available on P-B bookings with only active test-team members; not available on Mike's P-A booking or another team's booking; the audit shows "Mike as Host B". | M |
| E11 | Merchant no-show | Book P-A for the next slot; after its start, as host mark merchant no-show; undo; mark again. Repeat mark and undo by API. Try marking a future booking, and as a team admin or page owner. | Booking shows the no-show and who marked it; bookings list filter "Merchant no-show" finds it; the report counts it; webhook events `booking.no_show` and `booking.no_show_removed` (slim body, no invitee details) for the temporary endpoint; audit `booking.merchant_no_show` (a repeated mark writes nothing) and `booking.merchant_no_show_undo`; a future booking is refused; a team admin and a page owner cannot mark; no rep no-show is recorded for this booking later. | M; C→M (API) |
| E12 | Rep no-show (record mode) | (a) Book P-A; change nothing in Salesforce; wait until 30 minutes after the scheduled end. (b) Book again; after the start, set the Lead's Status Detail to "Call Back". (c) Cancelled booking. **Run after E7 passes.** | (a) Rep no-show recorded against Mike: booking notice ("Shadow record"), list filter, report, API field; in `record` mode no DM, no admin post, no Salesforce Task, no webhook; an agent and a team admin see nothing. Then, while only the test pages have Salesforce settings, switch to `notify` for one more booking and confirm the Slack DM, the admin channel post, the Salesforce Task (Subject "BTC Scheduler: Rep No-Show [<booking id>]", Completed, owner Mike) and the webhook `booking.rep_no_show`, then back to `record`. (b) held: `status_detail_changed`. (c) no check. **To avoid a real Salesforce missed-meeting post to the review channel**, change the test Lead's Status Detail between BTC's check (end + 30) and Salesforce's check (start + 60), or tell that channel's readers first. | M; C reads the check result and Salesforce |
| E13 | Salesforce Lead link and lookup (API) | Schedule on P-A by API with `salesforceLeadId` of the E1 test Lead (15-character form); then `GET /api/v1/bookings?salesforceLeadId=<18-char>`. **Lead Id matching part only after Lead Create step 2 is applied (4.4.7) and `SF_LEAD_ID_MATCH` is turned on for the test**; before that, only storage and lookup. Then book with the Lead Id of a Lead that has a different email, and with an unknown Lead Id. | Booking stores the 18-character id (`sf_lead_id` is still empty at insert); lookup returns this booking and the E1 chain. With step 2 and the switch on: Lead Create answers `updated` with `matchedBy: lead_id`; the Lead with a different email ends `skipped` (`lead_contact_mismatch`) and **writes nothing** (no phone, note, Task, Status or owner); an unknown Lead id ends `lead_id_not_found` with no new Lead. | C→M |
| E14 | Time off API | With an admin key: add time off for Host B over an open P-B slot; list; repeat with the same `idempotencyKey`; remove. | Slot disappears from P-B for Host B and returns after removal; entries equal Admin > Time off; the repeat returns `replayed: true`; audit rows written with `via` `api` and no note. | C→M |
| E15 | Outlook busy and all-day | Mike adds an Outlook busy event over an open P-A slot, and an all-day out-of-office on a future workday. | Busy slot gone within about 15 minutes (often 1 to 2); the whole local day blocked (FB-04 fixed; no late-day slots left in his zone); booking the busy slot before the sync is refused "slot taken". | M |
| E16 | Legacy host links | Open a manage link with the host replaced by `btcbookings.vercel.app`, and `https://btcbookings.vercel.app/mike-perticone/30min?utm_source=test`. | 307 to the same path on `book.bigthinkcapital.com`, query kept; manage page loads. | C |
| E17 | Calendly-style link | Open `https://book.bigthinkcapital.com/mike-perticone-bigthinkcapital/30min`. | 308 to `/mike-perticone/30min`. | C |
| E18 | MCP and API permissions | List tools with an admin token; call a new tool with a non-admin key if one exists. | New tools listed for the admin; `admin_only` otherwise. | C→M |
| E19 | Home page lookup | Only if D17 changes: S10 from the launch audit. | n/a | M |
| E20 | Cancel after the start | On a started test meeting: as the host (and as a team admin), try Cancel; as admin, cancel without and then with a reason; try REST cancel without a reason. | The host and the team admin cannot cancel (the button is absent, the action and the database trigger refuse); an admin needs a reason (3 characters or more); REST answers 409 `reason_required` without one; audit `booking.cancel` has `afterStart: true`. | M; C→M (API) |
| E21 | Outlook delete of a started meeting | Delete (and in a second booking move) the Outlook event of a started test meeting, on a team with the `auto_cancel` policy. | The booking is not cancelled or flagged and the merchant gets no cancellation email; the same change before the start behaves as before. | M |
| E22 | Reschedule after a swap | After E7, reschedule that booking from the invitee's manage link. | The swapped host (Host B) is kept, the new time was checked against Host B's own availability, and the Lead owner after the reschedule's lead job is Host B. | M; C verifies Salesforce |
| E23 | Dispute after a recorded rep no-show | After E12 (a), as host mark the merchant no-show on that booking. | 200; the rep record becomes "disputed" (admins and managers see it; the booking's audit entry and the answer do not name the rep record); an admin clears or keeps it; the report shows the dispute in its own column. | M |
| E24 | Team-limited webhook endpoint | In Admin > Webhooks try to subscribe a team-limited endpoint to `booking.rep_no_show`; with the temporary unscoped endpoint subscribed, run a `notify` rep no-show. | The form refuses with "Rep no-show events can only be sent to endpoints for all booking pages."; the unscoped endpoint receives `booking.rep_no_show` and, after Clear, `booking.rep_no_show_cleared`, with a slim body; no team-limited endpoint ever does. | M |
| E25 | Owner sync A to B to C | On a P-B booking hosted by Mike, swap to Host B and then to Host C in quick succession, and once with the first job delayed. | The Lead ends with Host C whichever job runs first; the earlier job ends `superseded` or `unchanged`; audit `booking.salesforce_owner` entries; the open "Meeting Booked" Task is owned by Host C. | M; C verifies LeadHistory |

### 8.3 Cleanup (same day)

| # | Step | Who |
|---|---|---|
| 8.3.1 | Cancel any remaining test bookings; remove leftover Outlook and `.ics` entries. | M |
| 8.3.2 | Delete the test Leads with their Tasks, notes, `Lead_Log_Detail__c` rows and CampaignMembers; Redis keys as in 4.4.4 (including `btc-scheduler:lead-action:<key>`). | M (OPS for Redis) |
| 8.3.3 | Confirm no opt-out row remains for Mike's mobile. | C→M |
| 8.3.4 | Delete the temporary webhook endpoint (so no endpoint subscribes to the new events); turn the test pages off (keep them for later regression tests); remove Host B's team admin role. | M |
| 8.3.5 | Claude confirms by SOQL that no `Testing__c` Lead from today remains. | C |

---

## 9. Calendly re-import

Imported bookings get no BTC emails, reminders, Outlook writes, Slack or Salesforce work; Calendly keeps handling them. Re-import keeps BTC's busy time and host lists in step while both systems take bookings.

| # | Step | Who | Done when |
|---|---|---|---|
| 9.1 | Full read-only pull with invitees (members, event types with host lists, availability, future events without status filter, invitees; optionally 90 days of past events). If the gateway redacts invitee emails, Mike runs the pull with the organization token instead. | C (or M) | Files in a private scratch folder, never in the repository |
| 9.2 | Build the snapshot: `python3 -I scripts/calendly-snapshot.py <dir> snapshot.json --window-from <now> --window-to <now + 6 months> --events ... --history ... --invitees ...`. | C | Builder accepts it |
| 9.3 | Dry run (Admin > Import with Apply unchecked, or `POST /api/v1/import/calendly`). Review warnings: team pages without hosts, members outside allowed domains, emails corrected, refusals (older or incomplete snapshot; more than a quarter of the window's bookings would be cancelled as missing). | C→M | Warnings explained |
| 9.4 | Apply. | M | Report saved |
| 9.5 | Check: imported upcoming count close to Calendly's active count (65 on 2026-12-03); the 7 new reps' pages exist (inactive); new pages get Salesforce settings by the B4 rules (re-run the plan, decision D11 of B4). | C | Counts recorded |
| 9.6 | Delete the snapshot and pull files (they hold invitee contact details). | C | Deleted |
| 9.7 | Repeat daily at a quiet time (about 20 minutes) until every link points to BTC Scheduler and the Calendly event types are off. | C→M | Daily log |

Never use **Take everything live**.

---

## 10. Partner page decisions

Decide before each team's wave. Default in brackets.

| # | Page | Decision | Recommendation |
|---|---|---|---|
| P1 | Renaissance Growth English `/t/rgrowth/financing-intro-call-rg` and Spanish `/t/rgrowth/big-think-capital-financing-intro-call-espanol/es` | Settings and readiness | `match_or_create`, ISO `001Vy00000IQlPAIA1`, mapping business name to Company and phone question to Phone; replace the free-text phone question with the phone field (so merchants can consent to texts; keep the mapping until verified with one booking); turn on the Skipped Converted log; host lists 40 and 3; queue sync stays manual; **last wave, after the holiday freeze** (3,084 bookings in 90 days, about 80% of volume). |
| P2 | Big Think Capital `/t/bigthinkcapital/business-financing-into-call` | Slug typo and ISO | Correct the slug to `...-intro-call` before go-live (the Calendly team link has no redirect anyway); no ISO (parity). |
| P3 | Klendify and Klendify Canada | Lead mode, partner extras, hosts | D16; partner duplicate check with recipients; Klendify Canada uses all team members (only 3 of 16 host it today). Good second-wave candidate (Canada: 24 bookings in 90 days). |
| P4 | GainWay `/t/gainway-capital/...` | Still in use? | Ask the partner (no booking since 2026-10-19); retire if not. Keep `/t/bigthinkcapital-gainway/intro-call` off. |
| P5 | Cashifi `/t/cashifi/cashifi-funding-review` | Still in use? | Ask (none since 2026-10-15); `update_only`, no ISO. |
| P6 | Pono `/t/pono-capital-group/financing-intro-call` | Still in use? Partner email | Ask (none since 2026-09-21); turn on the Lead-created email with an internal recipient first, then the partner's. |
| P7 | New Applicants `/t/new-applicants/financing-intro-call` | Mike in the pool | Already live; remove Mike from the pool after the tests unless he wants real bookings. |
| P8 | New York Savings `/t/btc-new-york-savings/new-meeting` | Keep or retire | Retire; clear `Account.Partner_Calendly_Link__c` (NYS meetings come through its own n8n flow). |
| P9 | HELOC follow-up link (Apex default `calendly.com/heloc-specialists/heloc-help-call`) | Target | After Corey Forsberg agrees: rename his BTC page to the Calendly slug `heloc`, take it live, set `HELOC_Help_Settings__c.Calendly_Url__c` to it (no deploy). |
| P10 | 7 teams with no members (8 pages) and other retired partner pages (Apten, RM HELOC+, Granton Hale, FBIG Purple, SDR, Send to Win, ...) | Retire | Keep inactive; deactivate "DEPRECATED - Voice Ai" on n8n-2 (books into Granton Hale) with Mike's approval. |
| P11 | 8 Document Review Call pages with a Q4-to-Q1 burst | REVIEW | Ask Sales what drove them; default retire. |
| P12 | Queue sync for partner teams | Link queues? | Keep every team manual at launch; pilot the sync later on Klendify Canada only, with the in-queue conversion model. |

For every partner team: send the new link from the link map (`docs/calendly-import.md`, Link map query) only after its page is live and shows times, and keep its Calendly page on until the partner confirms the switch.

---

## 11. Pilot reps

**How many:** 4 reps plus Mike. **Pages:** their personal KEEP pages only (Salesforce `update_only`, no ISO); their team-page hosting stays in Calendly until each team's wave. **How long:** at least 3 business days, extended until the exit criteria are met.

**Candidates** (from 90-day Calendly volume; Mike confirms and asks each rep and their team lead):

| Candidate | Why |
|---|---|
| Dylan Young | About 1 personal-page booking per business day (96 in 90 days); 8 Salesforce templates link his page (tests the template swap). |
| Kyler Kilpatrick | 99 personal-page bookings; 7 templates on his `15min` page, a MERGE case (tests D15). |
| Melany Zapata | Spanish-speaking host with a personal `/30min` page and 5 templates (tests Spanish bookings and texts). |
| Franco Ferraina or Sam Singh | Moderate volume (47 and 35), simple page set. |

Not in the pilot: Corey Forsberg (HELOC rename and Apex link depend on it), Anthony Zanfardino (templates point to deleted pages; fix first), the rep whose email differs between BTC Scheduler and Salesforce (4.3.5; fix one side first).

**Before T0:** each pilot rep signs in at `https://book.bigthinkcapital.com/login` (also connects Outlook), checks weekly hours and time off, sets the mobile number for text reminders if wanted, and confirms their Slack email matches.

**Exit criteria (all, reviewed by Mike at Gate C):**

- [ ] At least 15 real bookings across the pilot, including at least one reschedule and one cancel.
- [ ] Every booking: Outlook event and Teams link created, confirmation emails sent, reminders sent on time, no missed meeting reported by a rep.
- [ ] Every `sf_lead_create` job succeeded or has a stated reason (for example `no_open_lead` on `update_only`).
- [ ] No unexplained Admin > Errors fingerprint; no dead jobs other than cancelled reminders.
- [ ] Rep no-show results in `record` mode reviewed with each rep (false positives counted).
- [ ] Pilot reps' feedback collected and any fix shipped with a green CI run.

---

## 12. Link swap in Salesforce and templates

Swap a link only after its page is live **and** the target returns 200 and shows times. A paused page returns 404.

| # | Where | Count | Action | Who | When |
|---|---|---|---|---|---|
| 12.1 | Salesforce `User.Calendly__CalendlyLink__c` | 132 active users carried a link (2026-12-02) | Set to `https://book.bigthinkcapital.com/{slug}` from the mapping file; **blank** it for users with no live BTC page (do not point at an empty profile). | C→M (Claude builds the data-loader CSV and checks each target; Mike loads) | Per rep, after go-live |
| 12.2 | `Lead.Calendly_Link__c` (formula) and the 6 HELOC templates using it | 363,543 open Leads | Follows 12.1 automatically. | n/a | With 12.1 |
| 12.3 | Salesforce email templates with hard-coded Calendly URLs | 65 templates, 19 distinct URLs | Replace per the launch audit table 9.3; repoint Kyler Kilpatrick's `15min` templates to his kept page; Anthony Zanfardino's and Jon Strong's templates now (dead links already); change "my Calendly link" wording to "my booking link". | R (own folders), M (shared folders) | After the target page is live |
| 12.4 | Apex HELOC link (`HELOC_Help_Settings__c.Calendly_Url__c`) | 1 | P9. | M | Before the HELOC Calendly page is retired |
| 12.5 | `Account.Partner_Calendly_Link__c` (New York Savings) | 1 | P8. | M | With P8 |
| 12.6 | n8n onboarding workflows (Onboarding v3 Orchestrator and Apps, legacy Onboarding, Rippling Onboarding) | 4 | Stop the Calendly invite and Calendly link write; write the BTC link after first sign-in. | C→M (Claude edits only after Mike approves) | When the first wave is stable |
| 12.7 | Reps' Outlook signatures, snippets, Salesforce "insert Calendly link" use | About 58 emails and 49 tasks with calendly.com in 30 days | Each rep replaces with their `/{slug}` link. | R | After their page is live |
| 12.8 | Partner-held links | Per partner | From the link map; keep Calendly on until confirmed. | M | Per team wave |
| 12.9 | Calendly event types | 669 active | Turn each off once its links are swapped and no new Calendly bookings arrive for it. | M | After launch |
| 12.10 | Unchecked places (Pardot, three unreadable n8n workflows, Salesforce Flows and metadata) | Unknown | Check before Calendly is retired. | M, C | Before retirement |

Claude verifies each swap with a Salesforce SELECT and an HTTP check of the target.

---

## 13. Monitoring

| What | Where | Who | When | Act on |
|---|---|---|---|---|
| Admin Slack alerts | `SLACK_ADMIN_NOTIFY_CHANNEL` (alerts cron every 10 minutes) | Watcher | Continuous | Any new error fingerprint, dead job, broken Outlook connection, stalled sync |
| Admin overview | `/admin` | Watcher (M) | Hourly on T0 and wave days, then daily | Dead jobs (retry after fixing the cause), broken connections, held sign-ins on Admin > Users |
| Admin > Errors | `/admin/errors` | Watcher (M) | Hourly | `TurnstileConfigurationError`, `SmsNotConfiguredError`, `SlackUserNotFound`, `EntraAccountGone`, `DailyCapReached`, anything new |
| Admin > Salesforce jobs (including the new kinds) | `/admin/salesforce/jobs` | Watcher (M); C reads n8n side | Hourly | Look at attempt counts, not only failed (lead jobs retry for about 26.6 hours, rep no-show checks for about 74); a "paused until" notice means a circuit breaker is open |
| Vercel | Runtime logs and errors, 5xx on `/api/public/*`, function durations, cron invocations | M (C once team access is approved) | Hourly on T0 | 5xx, timeouts, crons not running |
| n8n | Executions of Lead Create, Lead Actions, Calendly Intake (should fall as links swap); error workflow posts | C (MCP Host `n8n_api_executions`) | Every 2 hours on T0, then daily | Errors, 401 (secret mismatch), 404 (inactive) |
| Twilio | Messaging logs: delivered, undelivered, failed; codes 21610 (opted out), 30007 (carrier filtering), 30032 (toll-free not verified) | M | Twice daily in the pilot | Filtering or verification errors: turn texts off on affected pages and fix the verification |
| Resend | Deliveries, bounces, complaints on `bigthinkcapital.com` | C (MCP Host `resend`), M (dashboard) | Daily | Bounce or complaint spikes; DMARC is `p=quarantine` |
| Supabase | Advisors, connection count, slow queries | C (MCP Host `supabase`), M | Daily | Pool exhaustion, lock waits |
| Salesforce | LeadHistory Owner rows by the integration user on swapped bookings; BTC rep no-show Tasks; Leads created by BTC | C (SOQL) | Daily | Owner not applied, wrong Lead; a skipped owner change or a Lead moved elsewhere |
| Rep no-shows | Reporting page and the check results | M with C | Daily in `record` mode | False positives by rep; the `not_evaluated` reasons (many `no_lead` or `history_unavailable` mean Lead Create or Lead field history is not in place); late actions from the follow-up read |
| Uptime | Technology Dashboard "BTC Bookings" | M, B | Continuous | Down alerts |
| Circuit breakers and the Salesforce lane | Admin overview, Admin > Salesforce jobs, `select name, consecutive_failures, open_until from app.circuit_breakers;`, `/api/cron/salesforce-jobs` in Vercel | Watcher (M); C | In the morning check and hourly on T0 | An open breaker (n8n or Salesforce down, or a workflow inactive: 401, 404), a lane job stuck pending, the cron not running |

End-of-day check (runbook "End-of-day check") plus the new kinds, every launch day. **All clean** means: no dead jobs except cancelled reminders; every new error fingerprint understood or ticketed; no open circuit breaker;  every Salesforce job succeeded or explained; every email job sent; no unexplained rep no-show.

---

## 14. Communications

All messages go out from Mike. Claude drafts.

| When | To | Content | Who |
|---|---|---|---|
| T-5 | Sales leadership and team leads | What changes, the pilot and waves, dates and the holiday freeze; **the rep no-show rule** (what counts, the 30-minute window after the scheduled end, `record` before `notify`, how disputes are cleared) agreed with leadership before any rep is told. | C→M |
| T-3 | Pilot reps (15-minute call) | Sign in, check hours and time off, Slack email, what to watch, how to report a problem, support hours. | C→M |
| T-1 | All reps | Sign in at `https://book.bigthinkcapital.com/login` (also connects Outlook) when your wave is announced; Agent quick start; support channel and hours; do not cancel Calendly meetings (Calendly keeps reminding for them); do not change your links until told your page is live; merchants who tick the box get text reminders; block time in Outlook; only admins create or change booking pages; **mark merchant no-shows** on the booking page after the start; **update the Lead Status or Status Detail after every meeting** (rep no-show rule; during `record` nothing is sent to anyone); team admins can change the host of their team's bookings; only admins cancel a meeting after it has started. | C→M |
| Per wave | Reps going live | "Your page is live: <link>. Update your signature and templates. Here is your link list." (from the link map) | C→M |
| Per team wave | Partners | New link; keep the Calendly page until they confirm. | C→M |
| Before `notify` | All reps | Rep no-show alerts start on <date>; how disputes and clearing work (Q7 answered). | C→M |
| After launch | Confluence | Agent quick start, Admin guide, go-live checklist page refreshed (only after Mike confirms). | C→M |

---

## 15. Cutover-day timeline (T0, first pilot day) and gates

| Time (ET) | # | Step | Who | Done when |
|---|---|---|---|---|
| Before | 15.0 | Name the watcher for T0 and wave days, and a back-up. | M | Named |
| 07:30 | 15.1 | Overnight review: admin alerts channel, Admin > Errors, dead jobs, n8n errors, crons ran (nine), Vercel errors, the breaker state, and the `record`-mode check results of the night (`select outcome, reason, count(*) from app.rep_no_show_checks where checked_at > now() - interval '1 day' group by 1, 2 order by 3 desc;`). | C (reads), M (Vercel, Admin) | Clean |
| 08:00 | 15.2 | Role checks (section 7). | M | Pass |
| 08:15 | 15.3 | End-to-end tests E1 to E25 (section 8), longest first: book the E12 rep no-show meeting and the E3 reminder booking first. **Turn `SF_LEAD_OWNER_SYNC` on immediately before E7** (only the test pages have Salesforce settings and the per-page setting, so no real Lead can change owner); turn it off again if E7 fails. E13 matching waits for Lead Create step 2 (4.4.7). | M; C verifies | Pass |
| 09:30 | 15.3a | **Only after E7 and E12 pass:** the B4 pilot wave. Apply Salesforce settings to the pilot reps' pages (4.5.2), then turn "Change the Salesforce Lead owner when the host changes" on for those pilot pages only. If E7 or E12 failed, no pilot page gets either, and the release runs as in section 5A. | C→M | Lead routing shows the pilot pages with settings and the checkbox only where intended |
| 09:45 | 15.4 | **Gate B: go/no-go for the pilot.** | M | Decision recorded |
| 10:00 | 15.5 | Pilot reps sign in (if not already); Admin > Import shows them connected. | R, M | Connected |
| 10:15 | 15.6 | **Go live** per pilot rep (Admin > Import row; never Take everything live). | M | Each rep URL returns 200 and shows times (C checks) |
| 10:30 | 15.7 | Swap the pilot reps' Salesforce user links (12.1); reps update signatures and templates. | C→M, R | Lead formula shows the new link (C checks) |
| 11:00 to 17:00 | 15.8 | Hourly monitoring (section 13); Claude's read-only checks every 2 hours. | Watcher, C | Logged |
| 12:00 | 15.9 | Midday checkpoint with Mike: bookings so far, errors, Salesforce jobs. | M, C | Noted |
| 13:00 | 15.10 | Test cleanup (8.3). | M, C | Done |
| 17:00 | 15.11 | End-of-day check. | M, C | All clean or ticketed |
| 17:30 | 15.12 | Decide: continue the pilot, fix forward, or roll back. | M | Recorded |
| Evening | 15.13 | Daily Calendly re-import (section 9). | C→M | Applied |

**Gate B (pilot go-live), all true:**

- [ ] Deploy complete; migrations 1 to 3 recorded (the eight launch files among them); the nine crons listed.
- [ ] S1 test buttons passed; E1 to E25 passed, or skipped with the stated reason (E13 matching waits for step 2; E9, E13, E14, E18 may be run by Claude with an admin key).
- [ ] Salesforce path proven (E1, E4, E7, E12, E22, E25 on a test Lead) and cleaned up; no open circuit breaker.
- [ ] Switch state as intended: `REP_NO_SHOW_MODE` `record`, `SF_LEAD_OWNER_SYNC` on only if E7 passed, `SF_LEAD_ID_MATCH` off until 4.4.7 is done.
- [ ] Texts delivered; STOP and START recorded.
- [ ] Role checks passed.
- [ ] No unexplained error since the deploy; no dead jobs except cancelled reminders.
- [ ] Watcher named; rep announcement sent; pilot reps briefed and signed in.
- [ ] Rollback targets recorded; Mike available all day.

**No-go or stop triggers at any time:** the rollback triggers in section 6.

**Gate C (each next wave):**

- [ ] Previous wave: at least 2 consecutive clean end-of-day checks (3 for the pilot, section 11).
- [ ] All Salesforce jobs of the previous wave succeeded or explained.
- [ ] No open rep-reported problem.
- [ ] For the next wave's pages: Salesforce settings applied (Lead routing shows 0 without settings), booking notifications set, most hosts signed in (every required host for collective pages, at least 80% for round robin), partner confirmed, link map ready.
- [ ] Calendly re-import applied that day.

---

## 16. Waves and after launch

| Wave | Scope | Earliest | Notes |
|---|---|---|---|
| W1 Pilot | 4 reps plus Mike, personal pages | T0 | Section 11. B4 settings and the per-page owner sync setting only after E7 and E12 pass (15.3a) |
| W2 Personal pages | Remaining KEEP personal pages, about 20 to 30 reps a day, team by team, each after the rep signs in | After Gate C | Link swap per rep; blank links for users with no live page |
| W3 Small partner teams | Klendify Canada, then Pono, GainWay, Cashifi (only those confirmed), Big Think Capital team page | After W2 is stable | P2 to P6 |
| W4 Klendify | Klendify team page | After W3 | D16, partner extras |
| W5 Renaissance Growth | English and Spanish pages | After the holiday freeze | P1; largest volume; most hosts must be signed in |
| Rep no-show `notify` | All | After at least 5 business days of `record` results reviewed by Mike, the comms, and **Q7, Q9 and Q10 answered** (open) | D2, D3, section 2 |

After launch (T+1 to T+30): daily re-import while Calendly links are live; turn off Calendly event types as their links are swapped; change the n8n onboarding workflows (12.6); medium fixes in priority order; keep `btcbookings.vercel.app` attached and the old Entra redirect URI until the rollback window closes. **Retire Calendly** only after its last meeting (currently 2027-01-29) and the last imported booking have passed: then deactivate the n8n Calendly intake, notification and lead flows, revoke and rotate the Calendly tokens (including the hard-coded ones in n8n), move `Lead.Calendly_Link__c` and the HELOC templates off the Calendly package field, remove the package and cancel Calendly. Keep the SF Token Broker and the shared writer permanently.

---

## 17. Risks to watch

| Risk | Mitigation |
|---|---|
| The launch APIs are built and merged on the release branch but have not run in production. | Gate A requires section 3 complete; every switch is off at deploy; do not compress testing to meet a date. |
| Rep no-show false positives damage trust. | D1 rule with its preconditions (the rep owned the Lead at the start, the Lead still says Meeting Booked, other records stop the check), D2 `record` mode first, D4 admin clear and dispute review, forced and late assignments never checked, leadership-approved comms; Q7 and Q9 answered before `notify`. |
| Duplicate missed-meeting alerts from Salesforce and BTC. | D3 before `notify`. |
| Owner change hits the wrong Lead (email match picked another open Lead) or is re-routed by a Salesforce flow. | Owner guard (D7), read-back, `matchedBy` recorded; Lead Id link for API bookings. |
| By-email mapping fails for users inactive in Salesforce or with mismatched emails. | 4.3.5 and 4.3.8 (overrides at Admin > Users > Salesforce user…); the owner sync skips visibly (`owner_not_found`, `owner_ambiguous`); the rep no-show check does not charge such a rep (`rep_not_in_salesforce`, `lead_owned_by_other`). Lead Create still resolves by plain email. |
| Preview deployment of the release branch hits the production database. | 3.11 check before pushing the branch. |
| Twilio verification text does not match the messages sent; carrier filtering. | 4.2.5; watch 30007 and 30032. |
| Only one Instant Rollback target if the release goes out as one push. | D19 two pushes. |
| Migration lock on a busy table during the deploy window. | Rehearsal (3.8), lock timeouts, concurrent indexes, deploy after 9 PM ET. |
| Salesforce token cache keeps a revoked session for up to 50 minutes. | Runbook note: delete Redis `sf:access_token` after changing the integration user. |
| No Salesforce sandbox reachable; tests use production. | Marked `Testing__c` Leads only, cleaned up the same day (8.3), confirmed by SOQL. |
| Holidays reduce staff and change booking patterns. | No waves Dec 23 to Jan 2; company holidays as time off (4.2.8). |
| Public repository. | D21. |
| A Salesforce Task naming a rep is visible to partner users. | 4.3.7 partner Lead visibility check; Q10; `REP_NO_SHOW_SF_TASK` off. |
| Lead Id sent to an older Lead Create workflow matches by email instead. | `SF_LEAD_ID_MATCH` stays off until step 2 is live and tested (4.4.7); off before any restore of Lead Create; the app fails such a job as `lead_id_not_honoured`. |
| A slow or inactive n8n delays bookings. | The Salesforce lane runs on its own cron and breakers; confirmations, Outlook and Slack never wait for n8n. |
| Validation locks during the launch migrations. | `validate constraint` runs in the same transaction in three files (`20261209120000`, `20261209120100`, `20261209120400`); small tables; rehearsal timings (3.8); lock timeouts. |
| Nobody subscribes webhooks to the new events too early. | No permanent endpoint subscribes until the rollback window closes; the temporary test endpoint is deleted the same day (8.3.4). |

---

## Appendix A. Read-only SQL for the checks (Supabase SQL editor)

```sql
-- Migrations recorded by the app
select name, applied_at from public.app_migrations order by name desc limit 10;

-- Merchant texts on every page after migration 3 (expect 0)
select count(*) from app.event_types where not ('sms' = any (merchant_reminder_channels));

-- Reps signed in and Outlook health
select count(*) filter (where entra_oid is not null) as signed_in, count(*) as active_users
from app.users where is_active;
select status, count(*) from app.calendar_connections group by 1;

-- Live pages
select count(*) filter (where is_active) as live, count(*) as total from app.event_types;

-- Today's jobs by kind and status
select kind, status, count(*) from app.jobs
where created_at >= date_trunc('day', now()) group by 1, 2 order by 1, 2;

-- Dead or failed jobs
select kind, status, count(*) from app.jobs where status in ('failed', 'dead') group by 1, 2 order by 1;

-- Emails that finished without being sent
select id, payload ->> 'template' as template, created_at from app.jobs
where kind = 'email_send' and status = 'succeeded' and result ->> 'sent' = 'false'
  and created_at >= date_trunc('day', now());

-- Salesforce lead jobs not done
select status, count(*), max(attempts) from app.sf_lead_jobs where status <> 'succeeded' group by 1;

-- Unresolved application errors
select source, route, error_name, message, occurrences, last_seen_at
from app.error_log where resolved_at is null order by last_seen_at desc limit 50;

-- Who acted as whom today (Sign in as)
select a.created_at, imp.name as admin, act.name as signed_in_as, a.action, a.entity_type
from app.audit_log a join app.users imp on imp.id = a.impersonator_user_id
left join app.users act on act.id = a.actor_user_id
where a.created_at >= date_trunc('day', now()) order by a.created_at desc;
```

Pages live without Salesforce settings: use **Admin > Lead routing** (it accounts for variants that inherit their parent's row).

### Launch APIs (read-only)

```sql
-- The eight launch migrations are recorded
select name from public.app_migrations where name >= '20261209' order by name;

-- Row-level security on the new tables
select relname, relrowsecurity from pg_class
where relnamespace = 'app'::regnamespace
  and relname in ('booking_no_shows', 'rep_no_show_checks', 'salesforce_user_links', 'api_idempotency_keys', 'circuit_breakers');

-- The new indexes are valid
select indexrelid::regclass, indisvalid from pg_index
where indexrelid::regclass::text in ('app.bookings_sf_lead_id_idx', 'app.bookings_sf_lead_id_requested_idx', 'app.bookings_end_check_idx');

-- Webhook checks accept the new events and keep rep events unscoped
select conrelid::regclass, conname, pg_get_constraintdef(oid) from pg_constraint
where conrelid in ('app.webhook_endpoints'::regclass, 'app.webhook_deliveries'::regclass) and contype = 'c';

-- The cancel guard is present
select tgname from pg_trigger where tgrelid = 'app.bookings'::regclass and not tgisinternal;

-- Salesforce lane jobs by kind and state
select kind, status, count(*) from app.jobs
where kind in ('sf_lead_create', 'sf_lead_owner_sync', 'rep_no_show_check', 'rep_no_show_followup', 'sf_rep_no_show_task')
  and created_at > now() - interval '1 day' group by 1, 2 order by 1, 2;

-- Rep no-show check outcomes
select outcome, reason, count(*) from app.rep_no_show_checks
where checked_at > now() - interval '1 day' group by 1, 2 order by 3 desc;

-- Circuit breakers
select name, consecutive_failures, open_until from app.circuit_breakers;

-- Open rep no-show disputes
select n.booking_id, n.user_id, n.mode, n.disputed_at from app.booking_no_shows n
where n.kind = 'rep' and n.undone_at is null and n.disputed_at is not null and n.dispute_closed_at is null;
```

Queries for swaps made while owner sync was off and for bookings made with a Lead Id during a rollback are in `docs/runbook.md` ("Launch APIs release").


## Appendix B. Who can run what (summary)

| Area | Claude | Mike |
|---|---|---|
| Code, tests, CI, reviews, docs in the repo | Yes | Approves merges |
| Push to the production branch (deploys) | Only with Mike's explicit go | Yes |
| Production migrations | Prepares SQL | Runs in the SQL editor |
| Vercel (deployments, env, logs, crons, rollback) | No (403) until team access is approved; then read only | Yes |
| n8n | Read workflows and executions; prepare files | Update, test-URL runs that write, activate, deactivate |
| Salesforce | SELECT, describe, flow reads | Any write: link fields, test record cleanup, custom settings |
| Admin > Settings, Admin > Import, Lead routing, Users, Time off | No | Yes |
| Booking tests on a phone, texts, personal inbox | No | Yes |
| Resend, Supabase history and advisors | Read | Dashboards |
| Twilio, Cloudflare, Entra | No | Mike; Entra with Brian |
| Messages to reps, partners, Slack | Drafts only | Sends |
| Calendly | Read-only pull, snapshot, dry-run preparation | Apply import; event type changes |
