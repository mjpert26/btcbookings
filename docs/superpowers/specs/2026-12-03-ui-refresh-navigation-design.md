# UI refresh: sidebar navigation, quick search and shared components

Status: approved by the owner on 2026-12-03 ("that looks good to me lets ship it") after reviewing the
mockups on the Design canvas "BTC Scheduler UI Refresh" (direction A, sidebar).

## Goal

Make the internal app (employee and admin pages) easier to find your way around and more pleasant
to use before launch, without changing what anyone is allowed to do. Public booking pages and
emails are out of scope.

## Decisions

- **Layout:** direction A. A left sidebar replaces the top navigation bar and the 14-tab admin
  scroller. Direction B (top bar with grouped menus) was not chosen.
- **Look:** keep the app's existing brand tokens in `src/app/globals.css` and `src/theme/brand.ts`
  (Inter and Montserrat, BTC Blue `#0D66A5`, all tuned for WCAG AA). The mockups used the company
  design system's font and blue; those are close but are not adopted here. Add only the tokens
  this work needs (shadows, a selected-item tint).
- **Permissions do not change.** Every item is shown only to roles that can already open it. The
  server checks (`requireUser`, `requireAdmin`, `requireCapability`, RLS) stay as they are; the
  navigation only hides what a role cannot use.

## 1. App shell

`src/app/(app)/layout.tsx` renders:

- On screens 1024 px and wider (`lg`): a fixed-width (256 px) sidebar on the left, and to its right
  a top bar (64 px) above the page content.
- Below 1024 px: the top bar only, with a menu button that opens the same sidebar as a drawer
  (focus moves into the drawer, Esc and the close button close it, focus returns to the menu
  button, the page behind is inert). The drawer closes on navigation.
- The Sign in as banner, the tab watcher and the Outlook reconnect banner keep their current
  behaviour and stay above the page content. The skip link still targets `#main`.
- The footer ("BTC Scheduling · Internal use only") is removed; the sidebar shows the product name.

### Sidebar

Top: the BTC logo and the product name "BTC Scheduling", linking to `/dashboard`.

One `<nav aria-label="Main">` containing:

| Item | Path | Who sees it |
|---|---|---|
| Dashboard | `/dashboard` | everyone |
| Bookings | `/bookings` | everyone |
| Booking pages | `/event-types` | everyone |
| Availability | `/availability` | everyone |
| Teams (label "My teams" for agents) | `/teams` | everyone |

Then, for admins, a link **Admin** (to `/admin`, the overview) followed by four labelled groups:

| Group | Items |
|---|---|
| People | Users `/admin/users`, Time off `/admin/time-off` |
| Booking flow | Home page routing `/admin/home-routing`, Lead routing (ISO) `/admin/salesforce/lead-routing`, Import `/admin/import` |
| Connections | Integrations `/admin/integrations`, Salesforce jobs `/admin/salesforce/jobs`, Sync status `/admin/sync`, Webhooks `/admin/webhooks` |
| System | Settings `/admin/settings`, Audit log `/admin/audit`, Errors `/admin/errors` |

For managers, a group headed "Admin" (plain text, not a link, since the overview is admin-only)
with Time off and Audit log. Agents see no admin items.

Each item has an icon (inline stroke SVG, `aria-hidden`), a 40 px or taller hit area, a hover tint
and, for the current page, `aria-current="page"` and the selected style (blue text on a light blue
tint). The current item is the longest path prefix match, so `/admin/salesforce/jobs` selects
"Salesforce jobs" and `/admin` selects "Admin" only on the overview itself. Pages without their
own item (for example `/admin/teams/<id>/sync`, `/bookings/<id>`) select their parent where one
exists (`/admin/teams/...` selects Sync status; `/bookings/<id>` selects Bookings).

Bottom: an account button (avatar, name, role label "Admin", "Manager" or "Agent") that opens the
account menu: the name and email, "View my booking page" (`/<slug>`, new tab), "API keys and
apps" (`/settings/integrations`, admins only, as `canUseIntegrations()` already decides) and "Sign
out" (the existing POST form). The old top-level "Integrations" link moves here, so "Integrations"
in the sidebar always means Admin > Integrations.

The admin tab bar (`src/app/(app)/admin/AdminNav.tsx`) is removed; the admin layout keeps its
capability check.

### Top bar

- Breadcrumb on wide screens: "Admin / People / Users" style, derived from the same navigation
  data as the sidebar (section, group, item). Pages outside the navigation show the item they
  belong to.
- A search button ("Search pages, people and booking pages", with a "Ctrl K" hint) that opens
  quick search.
- "Copy my link" (copies `${APP_BASE_URL}/<slug>`, the same URL "View my booking page" opens) with
  the existing copy feedback.

### Navigation data

All of the above comes from one pure module, `src/lib/nav.ts`:

- `navFor(role)` returns the sidebar sections and items for a role, using
  `src/lib/permissions.ts` (`can()`, `canUseIntegrations()`), not hard-coded role checks.
- `activeItem(nav, pathname)` and `breadcrumb(nav, pathname)` implement the matching rules above.

This module is unit tested for every role (items, order, labels) and for the matching rules.

## 2. Quick search (Ctrl+K)

A dialog opened by Ctrl+K (Cmd+K on macOS) anywhere in the internal app, and by the top bar's
search button. It is a combobox with a listbox of results grouped under headings; Up and Down move,
Enter opens, Esc closes and returns focus. It is not available on public pages.

Results:

1. **Go to:** the navigation items the user can see (from `navFor`), matched on label and group.
2. **People** (admins only): up to 5 users whose name or email matches, with role and active
   state. Opening one goes to `/admin/users?q=<email>`.
3. **Booking pages:** up to 8 pages the user can already see on the Booking pages list, matched on
   name or slug. Opening one goes to `/event-types/<id>`; a secondary "Copy link" action copies
   its public URL.

People and booking pages come from `GET /api/search?q=` (internal, signed-in users only):

- `q` is validated with Zod (trimmed, 2 to 100 characters; otherwise an empty result). `LIKE`
  wildcards are escaped as on the Users page.
- It runs in `withSessionUser(user, ...)` so RLS applies, and Sign in as sessions get the
  person's results.
- People are queried only when `can(user.role, "users.manage")`; others get an empty `people` list.
- Booking pages use the same visibility rule as the Booking pages list for that role, so the
  results never include a page the user could not see there. For agents this is pages they own,
  pages they host and pages of teams they are an active member of.
- The response contains only what the dialog shows: ids, names, slugs or public paths, role and
  active state. No Salesforce ids, weights or internal flags.
- Responses are `Cache-Control: no-store`. Requests are debounced on the client (200 ms) and stale
  responses are ignored.

## 3. Shared components

New, in `src/components/ui`:

- **Menu:** a button with `aria-haspopup="menu"` and `aria-expanded` that opens a panel of
  `role="menuitem"` entries (links, buttons, or form submit buttons). Arrow keys move, Home/End
  jump, Esc closes and returns focus, a click outside closes. The panel stays mounted while closed
  (hidden), so server action forms inside it keep their pending state and toasts.
- **Avatar:** photo when there is one, else initials on a tint; sizes sm and md.
- **StatusDot:** a coloured dot plus a text label (never colour alone): healthy, warning, danger,
  neutral.
- **FilterChips:** a row of links that set a query parameter, with `aria-current` on the selected
  one and an optional count.
- **CommandDialog:** the quick search dialog above.

Refreshed (same props, so existing pages keep working): Card (16 px radius, the cool blue shadow
from the design system), Table (uppercase small column headings, row hover tint, comfortable row
height), Badge (pill shape; existing tones kept), PageHeader (optional breadcrumb slot). New CSS
tokens go in `globals.css` and `brand.ts` together.

## 4. Pages changed

- **Admin > Users:** role filter chips (All, Agents, Managers, Admins, Needs attention) via
  `?role=` with counts. "Needs attention" means active users whose Outlook connection is not
  healthy, or inactive users who still host upcoming bookings. Each row shows an avatar, name and
  email; role badges; Outlook as a StatusDot; upcoming bookings; last sign-in; and one visible
  action ("Sign in as" for eligible users, "Reactivate" for inactive users) plus a **More
  actions** menu with: Add time off, the role changes ("Make agent", "Make manager", "Make admin",
  each hidden when it is the current role, and none for the last admin), and "Deactivate…",
  which opens the existing confirmation dialog. The long page description is shortened to one
  sentence. Search keeps working and combines with the chips.
- **Booking pages** (`/event-types`): the page title and nav label become "Booking pages". For
  people who can only view and copy (agents, after the launch permissions change), pages are shown
  as cards with the page name, team or "Personal", duration and location, the public link, and
  "Copy link" and "View page" buttons. People who manage pages keep the table with its actions.
  This part is done after the launch permissions branch is merged, because that branch changes
  the same page.

## 5. Not in scope

Public booking pages, emails, the dashboard's content, availability forms, a dark theme, an error
count on the Errors item, booking search in quick search, and Sign in as from quick search.

## 6. Testing

- Unit: `src/lib/nav.ts` for admin, manager and agent (items, labels, order, admin-only items),
  active item and breadcrumb matching, and the Users page filter function.
- Integration: `/api/search` for each role: admins get people, others never do; agents get only
  pages they can see (not pages of teams they are not on); Sign in as returns the person's
  results; wildcard escaping; invalid `q`; `no-store`.
- Component behaviour (e2e, internal suite): sidebar items per role (agent sees no Admin link and
  no Integrations; manager sees Time off and Audit log; admin sees the four groups);
  `aria-current` on the current page; the mobile drawer opens, traps focus, closes on Esc and on
  navigation; Ctrl+K opens quick search, keyboard selection navigates, Esc restores focus; the
  Users "More actions" menu works with the keyboard and its role change, time off and deactivate
  actions still work; Copy my link copies the right URL.
- Existing e2e tests that use `navigation "Main"` keep passing (the "Admin" link stays in that
  landmark for admins).
- `pnpm typecheck`, `pnpm lint`, unit, integration, internal and public e2e, and `pnpm build` pass.
- Screenshots at 1280 px and 390 px for admin, manager and agent are reviewed before deploy.

## 7. Changes after the review (2026-12-04)

The review of the built branch found defects; these fixes refine the design above.

- **Booking page search** uses the Booking pages list's own rule until the launch permissions are
  merged: pages the user owns and pages of teams the user is a team admin of (every team for
  admins). Membership or hosting alone, including paused or pending membership, no longer returns
  a team's pages. Plan Task I5 moves the list and search to one helper after the merge.
- **Opening a booking page result** goes to `/event-types/<id>` only for people who can change any
  page (`pages.manage_all`, admins). Everyone else opens the Booking pages list, which shows the
  page and its Copy link; with the launch permissions the editor refuses them.
- **`q`** with a control character (for example U+0000, which Postgres refuses) is invalid and
  gives an empty result. Admin > Users ignores such a search.
- **Shortcut:** Cmd+K on macOS and iOS (hint "⌘K"), Ctrl+K elsewhere ("Ctrl K"). On Apple
  platforms Ctrl+K is left to text fields.
- **Drawer:** it also closes when a link inside it leads to the current path (another query, or
  the same page) and when quick search opens a result.
- **Forced colours:** the selected quick search option has an outline (also in normal colours),
  and the selected filter chip and the sidebar's current item keep an outline.
- **Landmarks:** the desktop sidebar is `<aside aria-label="Sidebar">`.
- **Laptop widths:** table cells use 12 px between columns and 20 px at the edges (as in the
  mockup), the main column has 24 px side padding below 1536 px, and `Table` gains
  `stickyActions` (Admin > Users, Sync alerts), so the admin tables fit at 1280 px and row actions
  stay in view where a table still scrolls. The Team members table (`/teams/[id]`) gets
  `stickyActions` after the launch-permissions merge (plan Task I5).
- **Menus:** when a menu leaves the page while focused (a role change filters its row out), focus
  moves to a nearby row's menu button or to the list.

## 8. After the launch-permissions merge (2026-12-04)

- **One visibility rule:** the Booking pages list and quick search both use
  `bookingPagesVisibleTo()` (`src/server/search.ts`): every page for managers and admins; for
  agents, their own pages and the pages of teams where they are an active member or a team admin.
- **Opening a booking page result** as anyone but an admin goes to the page's card on the list,
  `/event-types#page-<id>`, which takes focus and an outline.
- **Booking pages:** "Event types" is "Booking pages" in every internal label. People who cannot
  change pages get the RepView cards (Copy link, View page, Copy Spanish link while the Spanish
  variant is on, Text reminders on when merchant texts are on); admins keep the management view.
  Two columns from 768 px, one on phones.
- **Tables:** every table with row actions uses `stickyActions`, the team page's Team members and
  Salesforce jobs included.
