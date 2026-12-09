# Slack setup

BTC Scheduler uses Slack for these things: channel and user group sync with team membership
(sections 5 to 8), operations alerts to an admin channel (section 9), booking
notifications to a bookings channel and to hosts (section 10), agent reminder direct
messages (`docs/reminders.md`), and messages about host swaps and rep no-shows (section 11).
All of them use the same bot token.

The app keeps Slack channels, and optionally one Slack user group per team, in step
with team membership. The direction is one way:

Salesforce Queue -> team member status in BTC Scheduler -> Slack channels and user group.

The full chain from the queue to booking pages and Slack is described in
`docs/queue-slack-sync.md`.

Slack membership never changes team membership. The app uses a bot token only; it receives
no events from Slack.

## 1. Create the app from the manifest

1. Sign in to the target workspace in a browser, then open https://api.slack.com/apps.
2. Choose **Create New App**, then **From a manifest**.
3. Pick the workspace (on Enterprise Grid, see section 3 first).
4. Paste the contents of `slack/manifest.yml` (YAML tab) and continue.
5. Review the summary. The bot scopes must be exactly:
   `channels:read`, `groups:read`, `channels:manage`, `groups:write`, `channels:join`,
   `users:read`, `users:read.email`, `chat:write`, `usergroups:read`, `usergroups:write`.
   An app created before the user group scopes were added must be updated from the
   manifest and reinstalled (section 2) before a user group link is turned live.
6. Choose **Create**.
7. Optional: under **Basic Information > Display Information**, upload the BTC app icon.

If manifest validation rejects the bot display name, change `features.bot_user.display_name`
to `btc-scheduler` and try again. The app name stays "BTC Scheduler".

## 2. Install to the workspace

1. In the app settings, open **Install App** and choose **Install to Workspace**
   (or **Request to Install** if the workspace requires approval).
2. Approve the requested permissions.
3. Copy the **Bot User OAuth Token**. It starts with `xoxb-`. Treat it as a secret.

Approval: many workspaces only let Workspace Owners or Admins install apps, or require an
app approval request. If you see **Request to Install**, a Workspace Owner or Admin (or an
Org Owner or Admin on Enterprise Grid) must approve it under app management before the token
is issued.

## 3. Enterprise Grid notes

- To install once at the organization level, set `settings.org_deploy_enabled: true` in the
  manifest before creating the app. An Org Owner or Admin then installs it to the org and
  adds it to each workspace that has team channels.
- Users in Grid may have `W...` user ids. Protected user ids accept both `U...` and `W...`.
- Org-level policies can block apps from managing channels. In that case Slack returns
  `restricted_action`, `enterprise_is_restricted` or `team_access_not_granted`, which the
  admin UI shows as a channel error.

## 4. Configure the token

The simplest way: at **Admin > Settings** (Slack), set the bot token (`SLACK_BOT_TOKEN`) and, optionally, the admin notice channel (`SLACK_ADMIN_NOTIFY_CHANNEL`, which also receives operations alerts, section 9), the bookings channel (`SLACK_BOOKINGS_CHANNEL`) and host direct messages (`SLACK_HOST_DMS`, section 10), then select **Check token** (Slack `auth.test`; nothing is posted). No redeploy is needed, and a value set there overrides Vercel. See `docs/settings.md`.

Or set them in Vercel:

1. In the Vercel project, open **Settings > Environment Variables**.
2. Add `SLACK_BOT_TOKEN` with the `xoxb-` token for the Production environment (and Preview
   only if previews should talk to the real workspace; normally they should not).
3. Optional: add `SLACK_ADMIN_NOTIFY_CHANNEL` with a channel id (for example `C0123456789`).
   Admin notices go to a channel config's own notice channel when set, otherwise to this one.
4. Redeploy so the functions pick up the new variables.

Set `SLACK_BOOKINGS_CHANNEL` and `SLACK_HOST_DMS` in Admin > Settings, not in Vercel. Their format is checked strictly, and an invalid Vercel value (for example `SLACK_HOST_DMS=true`, or a `#channel` name instead of an id) makes every request to the app fail until it is corrected. Admin > Settings refuses invalid values instead.

The token is read only on the server. When it is set in Admin > Settings it is stored encrypted; it is never written to logs.

## 5. Add the bot to channels

- **Private channels:** the bot cannot join on its own. Open the channel in Slack and run
  `/invite @BTC Scheduler`. Until then the channel shows health "bot not in channel".
- **Public channels:** nothing to do. The first sync calls `conversations.join`
  (`channels:join` scope) and retries.
- **Notice channel:** invite the bot to the channel that receives admin notices and
  operations alerts. The app does not request `chat:write.public`, so it can only post where
  it is a member.
- **Bookings channel:** for a private channel, invite the bot. For a public channel the bot
  joins on its first post (`channels:join`).

To find a channel id: open the channel, click its name, and copy the id at the bottom of the
About tab (it starts with `C`; older private channels may start with `G`).

## 6. Allow the app to remove members

Channels in **add and remove** mode need the app to be allowed to remove people.

Workspace Owners control this under **Settings & administration > Workspace settings >
Permissions > Channel Management**:

- "People who can remove members from public channels"
- "People who can remove members from private channels"

If the bot is not allowed, Slack returns `restricted_action` and the channel shows the error
"Slack workspace settings block removals by apps". A Workspace Owner or Admin must change the
setting (see `docs/runbook.md#slack-removals-blocked`). Invites keep working in the meantime.

## 7. Link a channel to a team (dry-run workflow)

1. An admin links the channel to a team with its channel id, the mode (`add only` or
   `add and remove`), any protected Slack user ids (for example managers who must never be
   removed) and an optional notice channel. The app checks the channel with
   `conversations.info` and records its name and health.
2. **New channel links always start in dry-run mode.** Sync jobs record what they would do
   (`would_do`) and make no invite or remove calls.
3. Open the channel preview. It compares team members with the current channel members and
   lists who would be added, who would be removed, protected users who would be kept, and
   members without a Slack account. Review it with the team lead.
4. Check the recent dry-run actions for the channel.
5. When the preview is right, turn dry run off. This change is audited.
6. Optionally run a full resync, which queues a sync for every team member.

Rules the sync follows:

- Active members are invited in both modes.
- Paused members, and members removed from the team, are removed only in `add and remove`
  mode. `add only` channels never remove anyone.
- Members pending onboarding are not invited until they become active.
- Protected users are never removed.
- Workspace owners, workspace admins and bot users are never removed. The app checks each
  person with `users.info` before a removal; if Slack cannot confirm the person, nothing is
  removed.
- People in the channel who are not on the team are never touched.
- `#general` and the bot itself are skipped.
- A member whose email has no Slack account is recorded as a warning and not retried.
- Teams with no Slack link get no Slack jobs at all.
- Without `SLACK_BOT_TOKEN`, Slack jobs succeed with `skipped: slack_not_configured` and
  change nothing.

## 8. Link a user group to a team

A team can have one Slack user group (for example `@partner-team`) that follows its roster
the same way as its channels. Slack user groups need a Standard plan or above.

1. In Slack, open **People > User groups**, open the group and copy its id (it starts
   with `S`).
2. On **Admin > Teams > (team) > Slack**, under **Slack user group**, enter the id, an
   optional handle for display, the mode and any protected user ids. Only global admins can
   do this. The app reads the group once with `usergroups.users.list` to check access. A
   user group can be linked to one team only.
3. **The link starts in dry-run mode.** Membership changes record `would_do` actions and
   make no `usergroups.users.update` calls. Review **Recent user group actions**.
4. **Check the mode.** The mode defaults to `add only`, which never removes anyone. To take
   reps who leave the partner's queue out of the group, set the mode to `add and remove`.
5. Turn dry run off when the actions look right. Optionally run **Full resync** to queue a
   sync for every team member.

Rules: active members are added; in `add and remove` mode paused and removed members are
taken out. Only team members are ever added or removed; everyone else in the group stays.
Protected users, workspace owners and admins, and bots are never removed. Slack does not
allow an empty user group, so removing the last member is skipped (disable the group in
Slack instead). Each job reads the link again after it takes the group's lock, so a change
to dry run, mode or protected users applies to jobs that are already waiting. Unlinking
waits for a job that is running on the group to finish.

Workspace owners can restrict who may create and change user groups in the workspace
permission settings (check the current menu names in Slack's help centre). If the app is
not allowed, Slack returns `permission_denied` and the user group shows an error.

## 9. Operations alerts

The alerts cron (`/api/cron/alerts`, every 10 minutes) posts operations alerts to
`SLACK_ADMIN_NOTIFY_CHANNEL`: new Admin > Errors entries, jobs that went dead, Outlook
connections that broke, Outlook calendar syncs stalled for more than an hour, and queue sync
alerts. Each condition is posted once. The full list and what to do are in `docs/runbook.md`
("Monitoring").

1. Choose a channel for admins, preferably private, and copy its id.
2. Invite the bot: `/invite @BTC Scheduler`. Without it the alert post fails with
   `not_in_channel`; the failure is recorded in Admin > Errors and the alert is not posted
   again.
3. Set `SLACK_ADMIN_NOTIFY_CHANNEL` (and `SLACK_BOT_TOKEN`) in Admin > Settings.

The same channel also receives three posts from the launch APIs release, each a `slack_admin_alert`
job (see section 11): a host change made with Assign anyway, a team admin assigning a meeting to
themselves, and, in `notify` mode, a rep no-show.

While the channel or the token is unset, the cron records nothing, so the first run after
both are set posts every condition of the last 24 hours. Alerts contain host names, page
slugs, booking ids and redacted error text, never invitee details or tokens.

## 10. Booking notifications

Replaces the n8n flow "Calendly — Notifications" for bookings made in BTC Scheduler. Both
settings are unset by default, so nothing is sent until an admin sets them in **Admin >
Settings** (Slack). They are checked when a job is queued and again when it runs, so turning
one off also stops messages already queued.

| Setting | Value | Effect |
|---|---|---|
| `SLACK_BOOKINGS_CHANNEL` | A channel id (`C...` or `G...`), not the channel name | A post for every booking created, rescheduled, cancelled or reassigned in the app |
| `SLACK_HOST_DMS` | `on` or `off` | `on`: a direct message to the assigned host at the same moments (a reassignment messages the new host), and a reminder 5 minutes before the meeting |

Setup:

1. Copy the bookings channel id (the Calendly flow posts to `#calendly-meetings`,
   `C09220MLLK0`). For a private channel, invite the bot first; otherwise Slack answers
   `channel_not_found` or `not_in_channel` and the post fails (Admin > Errors says to invite
   the bot). A public channel is joined on the first post.
2. Set `SLACK_BOOKINGS_CHANNEL` and, for host messages, `SLACK_HOST_DMS` to `on`.
3. Make a test booking and check the channel and the host's Slack messages.

Messages are in English. They show the meeting name (with the partner on team pages), the
host, the start time in the host's time zone with its abbreviation (the previous time on a
reschedule), the invitee's name and company, the location or Teams link (the invitee's
phone only for phone meetings), a link to the booking in the app (`/bookings/{id}`), and who
cancelled on cancellations. Invitee emails, manage links, other answers and cancellation
reasons are never included. For Teams meetings, a notice waits up to 3 minutes for the join
link. The content differs from the Calendly flow on purpose: times are in the host's zone
rather than Eastern, and the invitee's email and lead source are left out.

Rules:

- Hosts are found in Slack by email. A host whose email matches no Slack account is skipped
  (`no_slack_account`) and recorded once in Admin > Errors as `SlackUserNotFound`, with the
  host's page slug; make the Slack account's email match.
- A notice that has not gone out when the booking is cancelled or rescheduled is skipped as
  superseded, so a "New booking" never follows the cancellation.
- The 5-minute reminder is an ordinary agent reminder: it is cancelled and recreated on
  cancel, reschedule and reassignment, and a page that already has a Slack agent reminder at
  5 minutes sends one message, not two. A page with a Slack agent reminder at another offset
  sends both. Turning `SLACK_HOST_DMS` on adds the 5-minute reminder only to bookings created,
  rescheduled or reassigned after that.
- Deactivated hosts get no messages (`host_inactive`).
- Not covered: the previous host when a reschedule moves a round-robin booking to another
  host, and a host removed from a collective booking.
- Bookings imported from Calendly never get these messages. Keep "Calendly — Notifications"
  running for Calendly bookings until Calendly is retired. Posts for app bookings and
  Calendly bookings can share one channel; the same booking is never posted twice.

## 11. Host swaps and rep no-shows

The launch APIs release adds these Slack messages. All are in English and escape names the way the
booking notices do. None carries an invitee email or phone.

| Message | Where | Gate | Text |
|---|---|---|---|
| Booking channel post, reassigned | `SLACK_BOOKINGS_CHANNEL` | The channel is set | The existing reassigned notice, with "previously <name>" |
| DM to the new host | The host's DM | `SLACK_HOST_DMS` is `on` | The existing reassigned notice, with "previously <name>" |
| DM to the removed host (`booking_removed`) | The host's DM | `SLACK_HOST_DMS` is `on` | "You were removed from <page> on <time>. New host: <name>." The time is in the host's zone |
| Admin post for a forced swap | `SLACK_ADMIN_NOTIFY_CHANNEL` | The channel is set | "Host change with Assign anyway: <page>, <time ET>, <from> to <to> by <actor>. Overridden: <conflict kinds>." and the booking link. No reason text |
| Admin post for a team admin assigning a meeting to themselves | `SLACK_ADMIN_NOTIFY_CHANNEL` | The channel is set | "Team admin <name> assigned a meeting to themselves: <page>, <time ET>, previously <from>." and the booking link |
| DM to the rep (`rep_no_show`) | The rep's DM | The bot token is set and `REP_NO_SHOW_MODE` is `notify`. **Not** gated by `SLACK_HOST_DMS` | "Rep no-show recorded for your meeting on <time> (<page>, <invitee name>). Thirty minutes after the scheduled end the Salesforce Lead still said Meeting Booked and its Status and Status Detail had not changed since the start. If the meeting took place, update the Lead and tell your admin." and the booking link |
| Admin post for a rep no-show | `SLACK_ADMIN_NOTIFY_CHANNEL` | The channel is set and the mode is `notify` when the no-show is recorded | "Rep no-show: <rep>, <page>, <time ET>." and the booking link |

Rules:

- The merchant and both hosts are also emailed for a swap; email is covered in `docs/runbook.md`
  and does not depend on these settings.
- The rep DM is checked again when it runs: if the mode was switched to `record` or `off` after it
  was queued, it is skipped (`mode_not_notify`). The admin post is not: it is an ordinary
  `slack_admin_alert` job whose text was built when the no-show was recorded, so a post that is
  already queued is still sent after the mode is switched.
- Rep no-shows in `record` mode send nothing to Slack.
- Invite the bot to `SLACK_ADMIN_NOTIFY_CHANNEL` before the pilot, or these posts fail with
  `not_in_channel` and show only in Admin > Errors.

## 12. Troubleshooting

| Health or error | Meaning | Fix |
|---|---|---|
| bot not in channel | Private channel the bot is not in, or a wrong channel id. | `/invite @BTC Scheduler` in the channel, then run a health check. |
| Admin alert or booking post fails with `not_in_channel` or `channel_not_found` (Admin > Errors) | The bot is not in the admin or bookings channel, or the id is wrong. | `/invite @BTC Scheduler` in the channel, or correct the id in Admin > Settings. |
| `SlackUserNotFound` in Admin > Errors | A host's email matches no Slack account. | Make the Slack account's email match the BTC Scheduler email. |
| error: removals blocked (`restricted_action`) | Workspace settings stop the app removing members. | Section 6. |
| error: missing scope | The installed app lacks a scope. | Update the app from `slack/manifest.yml` and reinstall. |
| error: token invalid or revoked | `SLACK_BOT_TOKEN` is wrong or the app was uninstalled. | Reinstall, then set the new token at Admin > Settings (no redeploy). |
| error: archived | The channel was archived. | Unarchive it or remove the channel link. |
| warning: users_not_found | The member's email does not match a Slack account. | Fix the email in Slack or in the roster. |
| skipped: workspace_admin / bot_user | The person is a workspace owner, admin or a bot. | Expected; remove them by hand if needed. |
| user group error: not found (`no_such_subteam`) | Wrong user group id, or the group was deleted. | Check the id and relink. |
| user group error: `permission_denied` | Workspace settings stop the app changing user groups. | Section 8. |
| user group error: `plan_upgrade_required` | The workspace plan has no user groups. | Unlink the user group. |
| user group skipped: empty_group | Removing the member would leave the group empty. | Disable the group in Slack if it should be empty. |
