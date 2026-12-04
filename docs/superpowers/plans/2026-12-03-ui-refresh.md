# UI Refresh (Sidebar Navigation, Quick Search, Shared Components) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the internal app's top navigation and the admin tab bar with a role-aware left sidebar, add a top bar (breadcrumb, Ctrl+K quick search, Copy my link) and an account menu, refresh the shared UI components, and clean up Admin > Users, without changing what any role is allowed to do.

**Architecture:** One pure module (`src/lib/nav.ts`) derives the sidebar, the breadcrumb and the quick search "Go to" results from the role, using `src/lib/permissions.ts`. A client `AppShell` renders the sidebar (a column at 1024 px and wider, a modal `<dialog>` drawer below), the top bar and the quick search dialog; the server layout keeps `requireUser()` and passes plain data. Quick search reads people and booking pages from `GET /api/search`, which runs in the user's RLS transaction (`withSessionUser`). New shared components (Menu, Avatar, StatusDot, FilterChips, icons) live in `src/components/ui`; the Users page uses them with a pure filter helper (`src/lib/users-filter.ts`).

**Tech Stack:** Next.js 16 App Router (client components, route handlers), React 19, Tailwind v4 with brand tokens (`src/app/globals.css`, `src/theme/brand.ts`), Postgres via `postgres` (porsager) with RLS, Zod 4, Vitest (unit and integration projects), Playwright (internal e2e suite).

## Global Constraints

- Spec: `docs/superpowers/specs/2026-12-03-ui-refresh-navigation-design.md` (commit 6a484e3). It is the source of truth; this plan implements it. Approved by the owner on 2026-12-03.
- Mockups (layout, spacing and hierarchy only): `/tmp/claude-0/-home-user-btcbookings/a62f2f8c-6908-5f5e-86c3-cfb9139fa6af/scratchpad/ui-canvas/project/Main.dc.html` (admin Users page with sidebar), `RepView.dc.html` (agent view), `QuickSearch.dc.html` (Ctrl+K dialog). `TopMenus.dc.html` is the rejected direction B: ignore it. Where a mockup and the spec differ, the spec wins (for example: one `<nav aria-label="Main">` holds every sidebar item; quick search has no Bookings group and no Sign in as).
- Look: keep the app's brand tokens (Inter and Montserrat, BTC Blue `#0D66A5`, WCAG AA). Do not copy the mockups' design-system font or colours. New tokens only: `primaryTint` `#E8F1F9`, `hoverTint` `#EEF3F8`, `shadows.card`, `shadows.overlay`, `radiusCard` `1rem`, in `globals.css` and `brand.ts` together.
- Permissions do not change. Every item is shown only to roles that can already open it. Server checks (`requireUser`, `requireAdmin`, `requireCapability`, RLS) stay as they are.
- Sidebar items, labels, paths and order exactly as in the spec tables (section 1). "Teams" is labelled "My teams" for agents. Admins get an **Admin** link (`/admin`) and four groups: People, Booking flow, Connections, System. Managers get a plain-text "Admin" heading with Time off and Audit log. Agents get no admin items.
- The account menu holds the name and email, "View my booking page" (`${APP_BASE_URL}/<slug>`, new tab), "API keys and apps" (`/settings/integrations`, admins only through `canUseIntegrations()`) and "Sign out" (the existing POST form to `/api/auth/logout`). "Integrations" in the sidebar always means Admin > Integrations (`/admin/integrations`).
- Quick search: Ctrl+K (Cmd+K on macOS) and the top bar's search button. Results: Go to (navigation items the user can see), People (admins only, up to 5, opens `/admin/users?q=<email>`), Booking pages (up to 8, opens `/event-types/<id>`, secondary action copies the public URL). `GET /api/search?q=`: Zod, trimmed, 2 to 100 characters, otherwise an empty result; LIKE wildcards escaped; runs in `withSessionUser`; `Cache-Control: no-store`; only ids, names, emails (people, admins only), public paths, team names, role and active state. Client debounce 200 ms; stale responses ignored.
- Accessible by construction: real links and buttons, labels, visible focus (the global `:focus-visible` style), 44 px targets where practical (at least 40 px for list items), WCAG AA contrast, `prefers-reduced-motion` respected (only colour transitions, which the global rule already shortens). Internal UI is English only.
- Data access: web code uses `requireUser()` / `requireAdmin()` / `requireCapability()` and `withSessionUser(user, ...)`; ESLint refuses `withUser` under `src/app`. All tables are `app.table_name`. Zod for every external input.
- Next.js 16: read `node_modules/next/dist/docs/` before an unfamiliar API. Checked for this plan: `01-app/03-api-reference/03-file-conventions/route.md` (route handlers take a standard `Request`; `export const dynamic = "force-dynamic"`), `proxy.md` (the proxy matcher skips `/api/`, so `/api/search` checks the session itself).
- React lint (`eslint-plugin-react-hooks` 7, compiler rules on): do not call `setState` synchronously in an effect body, do not read `ref.current` during render, do not define components inside components. The code below follows these rules; keep it that way.
- Files off limits (other branches change them; touching them breaks the later merge): `src/app/(app)/event-types/**`, `src/app/(app)/teams/**`, `src/app/(app)/dashboard/**`, `src/components/app/DashboardHero.tsx`, `src/server/scheduling/**`. Only Task I5 (after the launch-permissions merge) edits `src/app/(app)/event-types/**`.
- Do not push, deploy, touch production, or use MCP tools. Use only the database names and ports this plan (or the orchestrator) gives your group. Never use the default `btc_scheduler_test` database and never use `DATABASE_URL` from the environment.
- Postgres 16 runs on `127.0.0.1:54329`, user `postgres`, no password. If it is not running: `/home/user/btcbookings/scripts/local-db.sh start`.
- `pnpm typecheck`, `pnpm lint`, `pnpm test:unit` must pass at the end of every task that touches code.
- Commit messages: plain professional English, never name an AI model, and end with exactly these two lines:

  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
  ```

- Code comments and docs: plain, professional, concise.
- Stop your dev servers and drop your databases when your group finishes.

**Plan dry run (2026-12-03):** every code change in Tasks N1 to U2 was applied, in plan order, to a scratch copy of commit 6a484e3. With all of it applied, `pnpm typecheck`, `pnpm lint`, `pnpm test:unit` (823 tests, including the new unit tests) and `pnpm build` passed. The integration and e2e tests in this plan were not run then (no database was assigned to the planning step); each group runs them.

---

## Execution order, branches and resources

The plan commit on `ui-refresh` is the starting point for every group. Groups run in this order:

```
NAV ─┐
KIT ─┼─> SH0 merges them into ui-refresh ─> SHELL ─┐
SEARCH┘                                            ├─> INTEGRATE (on ui-refresh)
KIT + NAV ─────────────────────────────> USERS ────┘
```

| Group | Branch | Worktree | Created from | Waits for | Integration DB | Internal e2e DB / port |
|---|---|---|---|---|---|---|
| NAV | `ui-nav` | `/home/user/btcbookings/.claude/worktrees/ui-nav` | `ui-refresh` | nothing | none | none |
| KIT | `ui-kit` | `/home/user/btcbookings/.claude/worktrees/ui-kit` | `ui-refresh` | nothing | none | `btc_ui_kit_e2e` / 3851 |
| SEARCH | `ui-search` | `/home/user/btcbookings/.claude/worktrees/ui-search` | `ui-refresh` | nothing | `btc_ui_search_it` | none |
| SHELL | `ui-shell` | `/home/user/btcbookings/.claude/worktrees/ui-shell` | `ui-refresh` after Task SH0 | NAV, KIT, SEARCH | none | `btc_ui_shell_e2e` / 3852 |
| USERS | `ui-users` | `/home/user/btcbookings/.claude/worktrees/ui-users` | `ui-kit`, then merges `ui-nav` | KIT, NAV | `btc_ui_users_it` | `btc_ui_users_e2e` / 3853 |
| INTEGRATE | `ui-refresh` | `/home/user/btcbookings/.claude/worktrees/ui-refresh` | itself | SHELL, USERS (Task I5 also the launch-permissions merge) | `btc_ui_int_it` | `btc_ui_int_e2e` / 3854; public e2e `btc_ui_int_pub` / 3855 |

If the orchestrator assigned other database names or ports, use those everywhere instead.

### Creating a group worktree (NAV, KIT, SEARCH, SHELL, USERS)

```bash
cd /home/user/btcbookings
git worktree add .claude/worktrees/<group-branch> -b <group-branch> <created-from>
cd .claude/worktrees/<group-branch>
pnpm install --frozen-lockfile --prefer-offline
```

### Running the internal e2e suite (groups with an e2e database)

Set the four values for your group, then build the scripts from the reference copies:

```bash
LABEL=<nav|kit|search|shell|users|integrate>
WT=/home/user/btcbookings/.claude/worktrees/<your worktree>
PORT=<your port>
DB=<your e2e database>
S=/tmp/claude-0/-home-user-btcbookings/a62f2f8c-6908-5f5e-86c3-cfb9139fa6af/scratchpad
mkdir -p $S/ui-build/$LABEL/shots
sed -e "s#/home/user/btcbookings/.claude/worktrees/wf_0fbf34a2-ed7-1#$WT#" -e "s/3795/$PORT/g" -e "s/btc_sia_r3_int/$DB/g" \
  $S/r3/dev.sh > $S/ui-build/$LABEL/dev.sh
sed -e "s#/home/user/btcbookings/.claude/worktrees/wf_0fbf34a2-ed7-1#$WT#" -e "s/3795/$PORT/g" -e "s/btc_sia_r3_int/$DB/g" \
  -e "s#scratchpad/r4/shots#scratchpad/ui-build/$LABEL/shots#" $S/r3/e2e.sh > $S/ui-build/$LABEL/e2e.sh
chmod +x $S/ui-build/$LABEL/dev.sh $S/ui-build/$LABEL/e2e.sh
cat $S/ui-build/$LABEL/dev.sh $S/ui-build/$LABEL/e2e.sh   # every path, port and database must be yours
```

Each full run:

1. Recreate the database (the suite changes data): `(cd $WT && scripts/e2e-internal-db.sh $DB)`.
2. Start the dev server in the background: `$S/ui-build/$LABEL/dev.sh > $S/ui-build/$LABEL/dev.log 2>&1` (Bash tool with `run_in_background`).
3. Wait until `curl -s -o /dev/null -w "%{http_code}" http://localhost:$PORT/login` prints `200` (the first compile can take a minute; poll, do not sleep in the foreground).
4. Run `$S/ui-build/$LABEL/e2e.sh 2>&1 | tee $S/ui-build/$LABEL/e2e-internal.log`. Extra arguments go to Playwright, for example `--project desktop` or `-g "sidebar"`.

The dev server reloads on file changes, so one server serves a whole task. Teardown when the group is done:

```bash
pkill -f "next dev -p $PORT" || true
psql -q postgres://postgres@127.0.0.1:54329/postgres -c "drop database if exists $DB with (force)"
```

### Running integration tests

```bash
cd $WT && env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/<your integration db> npx vitest run --project integration <files>
```

The global setup recreates that database from the migrations. Drop it when your group is done:
`psql -q postgres://postgres@127.0.0.1:54329/postgres -c "drop database if exists <db> with (force)"`.

---

## Interfaces between groups (the contract)

Parallel groups cannot see each other's code. Use these names, props and types exactly. A later group's typecheck is the check that they fit.

### From NAV: `src/lib/nav.ts`

```ts
export type NavIconName =
  | "dashboard" | "bookings" | "pages" | "availability" | "teams"
  | "admin" | "users" | "timeOff" | "homeRouting" | "leadRouting" | "import"
  | "integrations" | "salesforceJobs" | "sync" | "webhooks" | "settings" | "audit" | "errors" | "key";

export type NavItem = {
  id: string;                 // "dashboard", "admin.users", "account.apiKeys"; unique in a Nav
  label: string;
  href: string;
  icon: NavIconName;
  exact?: boolean;            // only href itself selects the item (the Admin overview)
  also?: readonly string[];   // more path prefixes that select the item
};
export type NavGroup = { label: string | null; items: NavItem[] };
export type NavSection = { id: "main" | "admin"; heading: string | null; link: NavItem | null; groups: NavGroup[] };
export type Nav = { sections: NavSection[]; account: NavItem[] };
export type NavCrumb = { label: string; href: string | null };
export type NavLink = NavItem & { trail: string[] };

export function navFor(role: Role): Nav;
export function activeItem(nav: Nav, pathname: string): NavItem | null;
export function breadcrumb(nav: Nav, pathname: string): NavCrumb[];
export function navLinks(nav: Nav): NavLink[];
```

Item ids: `dashboard`, `bookings`, `pages`, `availability`, `teams`, `admin`, `admin.users`, `admin.timeOff`, `admin.homeRouting`, `admin.leadRouting`, `admin.import`, `admin.integrations`, `admin.salesforceJobs`, `admin.sync`, `admin.webhooks`, `admin.settings`, `admin.audit`, `admin.errors`, `account.apiKeys`.

### From NAV: `src/lib/users-filter.ts`

```ts
export const USER_FILTERS: readonly ["all", "agent", "manager", "admin", "attention"];
export type UserFilter = (typeof USER_FILTERS)[number];
export const USER_FILTER_LABEL: Record<UserFilter, string>; // All, Agents, Managers, Admins, Needs attention
export type CalendarStatus = "healthy" | "broken" | "disconnected" | null;
export type UserFilterRow = { role: Role; isActive: boolean; calendar: CalendarStatus; upcoming: number };
export function parseUserFilter(value: unknown): UserFilter;          // "all" for anything unknown
export function needsAttention(row: UserFilterRow): boolean;
export function matchesUserFilter(row: UserFilterRow, filter: UserFilter): boolean;
export function countUserFilters(rows: readonly UserFilterRow[]): Record<UserFilter, number>;
export function userFilterParam(filter: UserFilter): string | null;  // ?role= value; null for "all"
export type OutlookTone = "healthy" | "warning" | "danger" | "neutral";
export function outlookState(calendar: CalendarStatus): { tone: OutlookTone; label: string };
```

### From KIT: `src/components/ui/*` and helpers

```ts
// src/components/ui/icons.tsx (no "use client"; usable anywhere)
export type IconName = NavIconName-compatible names (all 19 above)
  | "menu" | "close" | "search" | "copy" | "check" | "chevronDown" | "chevronUpDown" | "more" | "externalLink" | "signOut";
export function Icon(props: { name: IconName; className?: string; strokeWidth?: number }): JSX.Element; // aria-hidden svg, default size-5

// src/components/ui/Menu.tsx ("use client")
export type MenuItemTone = "default" | "danger";
export function Menu(props: {
  label?: string;            // accessible name of the trigger and the menu when the trigger has no text
  trigger: ReactNode;        // button content
  triggerClassName?: string; // default: buttonClass("secondary", "sm")
  align?: "start" | "end";   // default "end"
  header?: ReactNode;        // shown above the items, outside role="menu"
  panelClassName?: string;   // default width w-64
  children: ReactNode;       // MenuItem | MenuLink | MenuActionItem | MenuPostItem | MenuSeparator
}): JSX.Element;
export function MenuItem(props: { onSelect: () => void; tone?: MenuItemTone; children: ReactNode }): JSX.Element;
export function MenuLink(props: { href: string; newTab?: boolean; children: ReactNode }): JSX.Element;
export function MenuActionItem(props: { action: FormAction; hidden?: Record<string, string>; pendingLabel?: string; tone?: MenuItemTone; children: ReactNode }): JSX.Element;
export function MenuPostItem(props: { action: string; tone?: MenuItemTone; children: ReactNode }): JSX.Element;
export function MenuSeparator(): JSX.Element;

// src/components/ui/Avatar.tsx
export function Avatar(props: { name: string; photoUrl?: string | null; size?: "sm" | "md"; muted?: boolean; className?: string }): JSX.Element; // sm 32 px, md 36 px, aria-hidden

// src/components/ui/StatusDot.tsx
export type StatusTone = "healthy" | "warning" | "danger" | "neutral"; // same members as OutlookTone
export function StatusDot(props: { tone: StatusTone; children: ReactNode; className?: string }): JSX.Element;

// src/components/ui/FilterChips.tsx
export type FilterChip = { value: string | null; label: string; count?: number };
export function FilterChips(props: { label: string; param: string; chips: FilterChip[]; selected: string | null; basePath: string; params?: Record<string, string | null | undefined>; className?: string }): JSX.Element;

// src/components/ui/focus-trap.ts
export function trapTab(e: { key: string; shiftKey: boolean; preventDefault(): void }, container: HTMLElement): void;

// src/components/ui/Form.tsx (additions; existing props unchanged)
ActionForm props += { toastErrors?: boolean; role?: "none" }

// src/lib/initials.ts, src/lib/query-href.ts
export function initials(name: string): string;
export function hrefWith(basePath: string, params: Record<string, string | null | undefined>): string;
```

Tailwind classes made available by KIT's tokens: `bg-primary-tint`, `bg-hover-tint` (and `hover:bg-hover-tint`), `shadow-card`, `shadow-overlay`, `rounded-card`. SEARCH uses these class names before KIT is merged; they take effect after the merge.

Refreshed with the same props: `Card`, `CardHeader`, `CardBody`, `Table`, `THead`, `TBody`, `TR`, `TH`, `TD`, `Badge`, `StatusBadge`, `PageHeader` (its breadcrumb nav is renamed `aria-label="Page breadcrumb"`, because the top bar owns "Breadcrumb").

KIT also creates `tests/e2e/internal-helpers.ts`:

```ts
export const USER: string | undefined;    // E2E_USER_TOKEN (Ana Lopez)
export const ADMIN: string | undefined;   // E2E_ADMIN_TOKEN (Mike Perticone)
export const SHOTS: string;               // E2E_SHOT_DIR
export const DB_URL: string | undefined;  // E2E_INTERNAL_DATABASE_URL
export const APP_BASE: string;            // E2E_APP_BASE_URL without a trailing slash
export const MARA_ID = "55555555-5555-4555-8555-555555555555";
export function signIn(page: Page, token: string): Promise<void>;
export function go(page: Page, url: string): Promise<void>;
export function follow(page: Page, link: Locator, url: RegExp): Promise<void>;
export function visit(page: Page, url: string, shot: string): Promise<void>;
export function addSession(token: string, userId: string): Promise<void>;   // needs DB_URL
export function removeSession(token: string): Promise<void>;                // needs DB_URL
```

New e2e files must be named `*.internal.spec.ts` (the internal Playwright config matches `/internal\.spec\.ts/`). SHELL adds `tests/e2e/shell.internal.spec.ts`; USERS adds `tests/e2e/users.internal.spec.ts` and does not edit `tests/e2e/internal.spec.ts`.

### From SEARCH: `src/lib/search.ts`, `GET /api/search`, `CommandDialog`

```ts
// src/lib/search.ts (client-safe)
export const PEOPLE_LIMIT = 5;
export const PAGES_LIMIT = 8;
export const SEARCH_DEBOUNCE_MS = 200;
export function parseSearchQuery(raw: unknown): string | null;
export function escapeLike(text: string): string;
export type SearchPerson = { id: string; name: string; email: string; role: Role; active: boolean };
export type SearchPage = { id: string; name: string; publicPath: string; teamName: string | null };
export type SearchResponse = { people: SearchPerson[]; pages: SearchPage[] };
export const EMPTY_SEARCH: SearchResponse;
export type CommandNavItem = { id: string; label: string; href: string; trail: string[] }; // NavLink is assignable to it
export function matchNavItems<T extends CommandNavItem>(items: readonly T[], query: string): T[];
export function moveActive(current: number, delta: number, count: number): number;

// src/server/search.ts (server-only)
export type SearchViewer = { id: string; role: Role };
export function bookingPagesVisibleTo(tx: Tx, viewer: SearchViewer): PendingQuery fragment on alias `et`;
export function searchFor(tx: Tx, viewer: SearchViewer, query: string): Promise<SearchResponse>;

// src/app/api/search/route.ts
GET /api/search?q=   200 SearchResponse | 401 { error: "unauthorized" }; always Cache-Control: no-store

// src/components/app/CommandDialog.tsx ("use client")
export type CommandDialogProps = { open: boolean; onClose: () => void; items: CommandNavItem[]; appBaseUrl: string };
export function CommandDialog(props: CommandDialogProps): JSX.Element | null;
```

The dialog's accessible name is "Quick search"; its input is a `combobox` labelled "Search pages, people and booking pages"; results are a `listbox` "Results" with `group`s named "Go to", "People", "Booking pages" and `option`s; Enter opens, Shift+Enter copies a booking page link, Esc closes and returns focus to the element focused before it opened.

### Inside SHELL and USERS (not shared, listed for reviewers)

- SHELL: `AppShell({ nav, user, myLink, appBaseUrl, banner, notice, children })`, `Sidebar({ nav, user, myLink })`, `AccountMenu({ user, myLink, links })` with `AccountUser = { name; email; role; photoUrl }`, `TopBar({ nav, myLink, menuOpen, menuButtonRef, onOpenMenu, onOpenSearch })`, `MobileNav({ onClose, children })`, `CopyMyLink({ url })`, `CopyButton` gains `iconOnlyBelowSm?: boolean`. Accessible names: the account button contains "Account menu" (visually hidden); the drawer is `dialog` "Menu" with a "Close menu" button; the drawer opener is "Open menu"; the top bar search button is "Search pages, people and booking pages"; the copy button is "Copy my link".
- USERS: `Dialog` gains a controlled mode (`open?: boolean; onOpenChange?: (open: boolean) => void`, `trigger` optional), `DeactivateUser({ userId, name, upcomingBookings, open, onOpenChange })`, `UserRowActions({ user, isSelf, lastAdmin, canSignInAs })`. The row menu button is "More actions for {name}".

---

## File map

| File | Group | Change |
|---|---|---|
| `src/lib/nav.ts` | NAV | create |
| `src/lib/users-filter.ts` | NAV | create |
| `tests/unit/nav.test.ts`, `tests/unit/users-filter.test.ts` | NAV | create |
| `src/app/globals.css`, `src/theme/brand.ts` | KIT | tokens |
| `src/components/ui/icons.tsx`, `Avatar.tsx`, `StatusDot.tsx`, `FilterChips.tsx`, `Menu.tsx`, `menu-keys.ts`, `focus-trap.ts` | KIT | create |
| `src/components/ui/Card.tsx`, `Table.tsx`, `Badge.tsx`, `PageHeader.tsx`, `Form.tsx` | KIT | refresh / additive props |
| `src/lib/initials.ts`, `src/lib/query-href.ts` | KIT | create |
| `tests/unit/brand-tokens.test.ts`, `initials.test.ts`, `query-href.test.ts`, `menu-keys.test.ts` | KIT | create |
| `tests/e2e/internal-helpers.ts` | KIT | create; `tests/e2e/internal.spec.ts` imports it |
| `src/lib/search.ts`, `src/server/search.ts`, `src/app/api/search/route.ts` | SEARCH | create |
| `src/components/app/CommandDialog.tsx` | SEARCH | create |
| `tests/unit/search.test.ts`, `tests/integration/search-route.test.ts` | SEARCH | create |
| `src/components/app/{AppShell,Sidebar,AccountMenu,TopBar,MobileNav,CopyMyLink}.tsx` | SHELL | create |
| `src/components/app/CopyButton.tsx` | SHELL | additive prop |
| `src/app/(app)/layout.tsx`, `src/app/(app)/admin/layout.tsx` | SHELL | modify |
| `src/components/app/AppNav.tsx`, `src/app/(app)/admin/AdminNav.tsx` | SHELL | delete |
| `tests/e2e/internal.spec.ts` (nav-dependent tests), `tests/e2e/shell.internal.spec.ts` | SHELL | modify / create |
| `src/components/ui/Dialog.tsx` | USERS | controlled mode |
| `src/app/(app)/admin/(admin-only)/users/{page.tsx,DeactivateUser.tsx,UserRowActions.tsx}` | USERS | modify / create |
| `src/app/(app)/admin/_actions/users.ts` | USERS | role message wording |
| `tests/integration/users-role-action.test.ts`, `tests/e2e/users.internal.spec.ts` | USERS | create |
| `README.md`, `docs/internal-ui.md`, `docs/audit-log.md`, `docs/api-and-mcp.md`, `docs/runbook.md` | INTEGRATE | docs |
| `src/components/app/BookingPageCard.tsx`, `src/app/(app)/event-types/**` | INTEGRATE (I5, after the launch-permissions merge) | create / modify |

---
## Group NAV (parallel): navigation data and the Users filter

Worktree: `/home/user/btcbookings/.claude/worktrees/ui-nav`, branch `ui-nav` from `ui-refresh` (see "Creating a group worktree"). Pure TypeScript, unit tests only. No database, no server.

### Task N1: `navFor()` and `navLinks()`

**Files:**
- Create: `src/lib/nav.ts`
- Test: `tests/unit/nav.test.ts`

**Interfaces:**
- Consumes: `can`, `canUseIntegrations`, `ROLES`, `type Capability`, `type Role` from `src/lib/permissions.ts`.
- Produces: the types and `navFor`, `navLinks` listed under "From NAV" in the contract.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/nav.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { navFor, navLinks, type Nav } from "@/lib/nav";
import { ROLES } from "@/lib/permissions";

/** Each section as { heading, link, groups: [[group label, ...item labels]] }. */
const shape = (nav: Nav) =>
  nav.sections.map((s) => ({
    heading: s.heading,
    link: s.link?.label ?? null,
    groups: s.groups.map((g) => [g.label, ...g.items.map((i) => i.label)]),
  }));

const MAIN = ["Dashboard", "Bookings", "Booking pages", "Availability"];

describe("navFor", () => {
  it("gives admins the main items, the Admin overview link and four labelled groups", () => {
    expect(shape(navFor("admin"))).toEqual([
      { heading: null, link: null, groups: [[null, ...MAIN, "Teams"]] },
      {
        heading: null,
        link: "Admin",
        groups: [
          ["People", "Users", "Time off"],
          ["Booking flow", "Home page routing", "Lead routing (ISO)", "Import"],
          ["Connections", "Integrations", "Salesforce jobs", "Sync status", "Webhooks"],
          ["System", "Settings", "Audit log", "Errors"],
        ],
      },
    ]);
  });

  it("gives managers Time off and Audit log under a plain Admin heading", () => {
    expect(shape(navFor("manager"))).toEqual([
      { heading: null, link: null, groups: [[null, ...MAIN, "Teams"]] },
      { heading: "Admin", link: null, groups: [[null, "Time off", "Audit log"]] },
    ]);
  });

  it("gives agents the main items only, with My teams", () => {
    expect(shape(navFor("user"))).toEqual([{ heading: null, link: null, groups: [[null, ...MAIN, "My teams"]] }]);
  });

  it("links every item to its page", () => {
    const hrefs = Object.fromEntries(navLinks(navFor("admin")).map((l) => [l.label, l.href]));
    expect(hrefs).toEqual({
      Dashboard: "/dashboard",
      Bookings: "/bookings",
      "Booking pages": "/event-types",
      Availability: "/availability",
      Teams: "/teams",
      Admin: "/admin",
      Users: "/admin/users",
      "Time off": "/admin/time-off",
      "Home page routing": "/admin/home-routing",
      "Lead routing (ISO)": "/admin/salesforce/lead-routing",
      Import: "/admin/import",
      Integrations: "/admin/integrations",
      "Salesforce jobs": "/admin/salesforce/jobs",
      "Sync status": "/admin/sync",
      Webhooks: "/admin/webhooks",
      Settings: "/admin/settings",
      "Audit log": "/admin/audit",
      Errors: "/admin/errors",
      "API keys and apps": "/settings/integrations",
    });
  });

  it("offers API keys and apps in the account menu to admins only", () => {
    expect(navFor("admin").account.map((i) => [i.id, i.label, i.href, i.icon])).toEqual([
      ["account.apiKeys", "API keys and apps", "/settings/integrations", "key"],
    ]);
    expect(navFor("manager").account).toEqual([]);
    expect(navFor("user").account).toEqual([]);
  });

  it("never puts Settings > Integrations in the sidebar; Integrations there is Admin > Integrations", () => {
    for (const role of ROLES) {
      const sidebar = navFor(role).sections.flatMap((s) => [...(s.link ? [s.link] : []), ...s.groups.flatMap((g) => g.items)]);
      expect(sidebar.map((i) => i.href)).not.toContain("/settings/integrations");
      expect(sidebar.filter((i) => i.label === "Integrations").map((i) => i.href)).toEqual(role === "admin" ? ["/admin/integrations"] : []);
    }
  });

  it("uses unique ids and gives every item an icon", () => {
    for (const role of ROLES) {
      const links = navLinks(navFor(role));
      expect(new Set(links.map((l) => l.id)).size).toBe(links.length);
      for (const l of links) expect(l.icon, l.id).toMatch(/^[a-zA-Z]+$/);
    }
  });
});

describe("navLinks", () => {
  it("lists every link in sidebar order with the headings above it, then the account links", () => {
    const admin = navLinks(navFor("admin")).map((l) => [l.label, l.trail.join(" / ")]);
    expect(admin.slice(0, 7)).toEqual([
      ["Dashboard", ""],
      ["Bookings", ""],
      ["Booking pages", ""],
      ["Availability", ""],
      ["Teams", ""],
      ["Admin", ""],
      ["Users", "Admin / People"],
    ]);
    expect(admin.at(-2)).toEqual(["Errors", "Admin / System"]);
    expect(admin.at(-1)).toEqual(["API keys and apps", "Account"]);
    expect(navLinks(navFor("manager")).slice(-2).map((l) => [l.label, l.trail])).toEqual([
      ["Time off", ["Admin"]],
      ["Audit log", ["Admin"]],
    ]);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm exec vitest run --project unit tests/unit/nav.test.ts`
Expected: FAIL with an import error ("Failed to resolve import "@/lib/nav"" or similar).

- [ ] **Step 3: Write the implementation**

Create `src/lib/nav.ts`:

```ts
import { can, canUseIntegrations, type Capability, type Role } from "@/lib/permissions";

/**
 * Navigation of the internal app. The sidebar, the top bar breadcrumb and the "Go to" results of
 * quick search all come from navFor(role). An item is shown only to roles that can open its
 * page; the pages still check access on the server (requireUser, requireAdmin,
 * requireCapability, RLS). Pure module: no React and no server code, so it runs on the client.
 * See docs/superpowers/specs/2026-12-03-ui-refresh-navigation-design.md.
 */

/** Icon names; src/components/ui/icons.tsx draws each one. */
export type NavIconName =
  | "dashboard"
  | "bookings"
  | "pages"
  | "availability"
  | "teams"
  | "admin"
  | "users"
  | "timeOff"
  | "homeRouting"
  | "leadRouting"
  | "import"
  | "integrations"
  | "salesforceJobs"
  | "sync"
  | "webhooks"
  | "settings"
  | "audit"
  | "errors"
  | "key";

export type NavItem = {
  /** Stable key, unique in a Nav: "dashboard", "admin.users", "account.apiKeys". */
  id: string;
  label: string;
  href: string;
  icon: NavIconName;
  /** Only `href` itself selects the item, not the pages below it (the Admin overview). */
  exact?: boolean;
  /** More path prefixes that select the item: pages without an item of their own. */
  also?: readonly string[];
};

export type NavGroup = {
  /** Group heading ("People"), or null for a group without one. */
  label: string | null;
  items: NavItem[];
};

export type NavSection = {
  id: "main" | "admin";
  /** Plain-text heading of the section ("Admin" for managers), or null. */
  heading: string | null;
  /** A link shown first in the section (the Admin overview for admins), or null. */
  link: NavItem | null;
  groups: NavGroup[];
};

export type Nav = {
  sections: NavSection[];
  /** Account menu links that depend on permissions ("API keys and apps" for admins). */
  account: NavItem[];
};

/** One breadcrumb entry. `href` is null for headings and for the page being shown. */
export type NavCrumb = { label: string; href: string | null };

/** A navigation link with the headings above it ("Admin", "People"), for quick search. */
export type NavLink = NavItem & { trail: string[] };

type Gated = NavItem & { capability: Capability };

/**
 * The Admin overview and every admin item except Time off and Audit log are in the
 * (admin-only) route group, whose layout calls requireAdmin(). Each of those items uses a
 * capability that only admins hold, so they show exactly for admins. Time off
 * (time_off.read_all) and Audit log (audit.read) are open to managers, read-only.
 * tests/unit/nav.test.ts checks the result for every role.
 */
const ADMIN_OVERVIEW: Gated = { id: "admin", label: "Admin", href: "/admin", icon: "admin", exact: true, capability: "users.manage" };

const ADMIN_GROUPS: { label: string; items: Gated[] }[] = [
  {
    label: "People",
    items: [
      { id: "admin.users", label: "Users", href: "/admin/users", icon: "users", capability: "users.manage" },
      { id: "admin.timeOff", label: "Time off", href: "/admin/time-off", icon: "timeOff", capability: "time_off.read_all" },
    ],
  },
  {
    label: "Booking flow",
    items: [
      { id: "admin.homeRouting", label: "Home page routing", href: "/admin/home-routing", icon: "homeRouting", capability: "pages.manage_all" },
      {
        id: "admin.leadRouting",
        label: "Lead routing (ISO)",
        href: "/admin/salesforce/lead-routing",
        icon: "leadRouting",
        capability: "salesforce.manage",
        // Bulk settings and a page's Salesforce settings are opened from Lead routing.
        also: ["/admin/salesforce/bulk", "/admin/event-types"],
      },
      { id: "admin.import", label: "Import", href: "/admin/import", icon: "import", capability: "import.manage" },
    ],
  },
  {
    label: "Connections",
    items: [
      { id: "admin.integrations", label: "Integrations", href: "/admin/integrations", icon: "integrations", capability: "integrations.manage" },
      { id: "admin.salesforceJobs", label: "Salesforce jobs", href: "/admin/salesforce/jobs", icon: "salesforceJobs", capability: "salesforce.manage" },
      // New team, a team's queue sync and its Slack settings live under /admin/teams.
      { id: "admin.sync", label: "Sync status", href: "/admin/sync", icon: "sync", capability: "teams.manage", also: ["/admin/teams"] },
      { id: "admin.webhooks", label: "Webhooks", href: "/admin/webhooks", icon: "webhooks", capability: "integrations.manage" },
    ],
  },
  {
    label: "System",
    items: [
      { id: "admin.settings", label: "Settings", href: "/admin/settings", icon: "settings", capability: "integrations.manage" },
      { id: "admin.audit", label: "Audit log", href: "/admin/audit", icon: "audit", capability: "audit.read" },
      { id: "admin.errors", label: "Errors", href: "/admin/errors", icon: "errors", capability: "errors.read" },
    ],
  },
];

function toItem(gated: Gated): NavItem {
  const item: NavItem = { id: gated.id, label: gated.label, href: gated.href, icon: gated.icon };
  if (gated.exact) item.exact = true;
  if (gated.also) item.also = gated.also;
  return item;
}

/** The sidebar sections and account links for a role. */
export function navFor(role: Role): Nav {
  const main: NavSection = {
    id: "main",
    heading: null,
    link: null,
    groups: [
      {
        label: null,
        items: [
          { id: "dashboard", label: "Dashboard", href: "/dashboard", icon: "dashboard" },
          { id: "bookings", label: "Bookings", href: "/bookings", icon: "bookings" },
          { id: "pages", label: "Booking pages", href: "/event-types", icon: "pages" },
          { id: "availability", label: "Availability", href: "/availability", icon: "availability" },
          // Admins and managers see every team; agents only the teams they belong to.
          { id: "teams", label: can(role, "pages.read_all") ? "Teams" : "My teams", href: "/teams", icon: "teams" },
        ],
      },
    ],
  };
  const sections: NavSection[] = [main];
  const groups = ADMIN_GROUPS.map((g) => ({ label: g.label, items: g.items.filter((i) => can(role, i.capability)).map(toItem) })).filter(
    (g) => g.items.length > 0,
  );
  if (can(role, ADMIN_OVERVIEW.capability)) {
    sections.push({ id: "admin", heading: null, link: toItem(ADMIN_OVERVIEW), groups });
  } else if (groups.length) {
    // Without the overview (managers), the admin items form one group under a plain heading.
    sections.push({ id: "admin", heading: "Admin", link: null, groups: [{ label: null, items: groups.flatMap((g) => g.items) }] });
  }
  const account: NavItem[] = canUseIntegrations(role)
    ? [{ id: "account.apiKeys", label: "API keys and apps", href: "/settings/integrations", icon: "key" }]
    : [];
  return { sections, account };
}

/** Every link of the nav in sidebar order, then the account links, each with its headings. */
export function navLinks(nav: Nav): NavLink[] {
  const links: NavLink[] = [];
  for (const section of nav.sections) {
    if (section.link) links.push({ ...section.link, trail: [] });
    const top = section.link?.label ?? section.heading;
    for (const group of section.groups) {
      const trail = [top, group.label].filter((s): s is string => Boolean(s));
      for (const item of group.items) links.push({ ...item, trail: [...trail] });
    }
  }
  for (const item of nav.account) links.push({ ...item, trail: ["Account"] });
  return links;
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm exec vitest run --project unit tests/unit/nav.test.ts`
Expected: PASS (8 tests).

- [ ] **Step 5: Commit**

```bash
git add src/lib/nav.ts tests/unit/nav.test.ts
git commit -m "Add the navigation data for the internal app sidebar

navFor(role) returns the sidebar sections and the account menu links for a
role, using can() and canUseIntegrations(); navLinks() flattens them with
their headings for quick search.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv"
```

### Task N2: `activeItem()` and `breadcrumb()`

**Files:**
- Modify: `src/lib/nav.ts` (append)
- Test: `tests/unit/nav.test.ts` (append)

**Interfaces:**
- Produces: `activeItem(nav, pathname): NavItem | null` (longest path-prefix match on segment boundaries; `exact` items match only themselves; `also` prefixes count; the account links are not sidebar items and never match) and `breadcrumb(nav, pathname): NavCrumb[]`.

- [ ] **Step 1: Write the failing tests**

Change the first import line of `tests/unit/nav.test.ts` to:

```ts
import { activeItem, breadcrumb, navFor, navLinks, type Nav } from "@/lib/nav";
```

Append to `tests/unit/nav.test.ts`:

```ts
describe("activeItem", () => {
  const admin = navFor("admin");

  it.each([
    ["/dashboard", "dashboard"],
    ["/bookings", "bookings"],
    ["/bookings/b1000000-0000-4000-8000-000000000001", "bookings"],
    ["/event-types/new", "pages"],
    ["/event-types/e1/variants", "pages"],
    ["/teams/aaaa/branding", "teams"],
    ["/availability/", "availability"],
    ["/admin", "admin"],
    ["/admin/", "admin"],
    ["/admin/users", "admin.users"],
    ["/admin/time-off", "admin.timeOff"],
    ["/admin/salesforce/jobs", "admin.salesforceJobs"],
    ["/admin/salesforce/lead-routing", "admin.leadRouting"],
    ["/admin/salesforce/bulk", "admin.leadRouting"],
    ["/admin/event-types/e1/salesforce", "admin.leadRouting"],
    ["/admin/teams/new", "admin.sync"],
    ["/admin/teams/aaaa/sync", "admin.sync"],
    ["/admin/teams/aaaa/slack", "admin.sync"],
  ])("selects the item for %s", (path, id) => {
    expect(activeItem(admin, path)?.id).toBe(id);
  });

  it("selects nothing outside the sidebar, and the overview only on itself", () => {
    for (const path of ["/", "/settings/integrations", "/administrator", "/bookingsx", "/admin/no-such-page"]) {
      expect(activeItem(admin, path), path).toBeNull();
    }
  });

  it("matches only what the role can see", () => {
    const manager = navFor("manager");
    expect(activeItem(manager, "/admin/time-off")?.id).toBe("admin.timeOff");
    expect(activeItem(manager, "/admin/audit")?.id).toBe("admin.audit");
    expect(activeItem(manager, "/admin")).toBeNull();
    expect(activeItem(navFor("user"), "/admin/users")).toBeNull();
    expect(activeItem(navFor("user"), "/teams")?.label).toBe("My teams");
  });
});

describe("breadcrumb", () => {
  it("names the section, the group and the item on admin pages", () => {
    expect(breadcrumb(navFor("admin"), "/admin/users")).toEqual([
      { label: "Admin", href: "/admin" },
      { label: "People", href: null },
      { label: "Users", href: null },
    ]);
  });

  it("links the item from the pages below it", () => {
    expect(breadcrumb(navFor("admin"), "/admin/teams/aaaa/sync")).toEqual([
      { label: "Admin", href: "/admin" },
      { label: "Connections", href: null },
      { label: "Sync status", href: "/admin/sync" },
    ]);
    expect(breadcrumb(navFor("user"), "/bookings/b1")).toEqual([{ label: "Bookings", href: "/bookings" }]);
  });

  it("shows the overview and main items alone", () => {
    expect(breadcrumb(navFor("admin"), "/admin")).toEqual([{ label: "Admin", href: null }]);
    expect(breadcrumb(navFor("user"), "/dashboard")).toEqual([{ label: "Dashboard", href: null }]);
  });

  it("uses the plain Admin heading for managers", () => {
    expect(breadcrumb(navFor("manager"), "/admin/audit")).toEqual([
      { label: "Admin", href: null },
      { label: "Audit log", href: null },
    ]);
  });

  it("names the account pages the role can open, and nothing else", () => {
    expect(breadcrumb(navFor("admin"), "/settings/integrations")).toEqual([{ label: "API keys and apps", href: null }]);
    expect(breadcrumb(navFor("user"), "/settings/integrations")).toEqual([]);
    expect(breadcrumb(navFor("admin"), "/")).toEqual([]);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm exec vitest run --project unit tests/unit/nav.test.ts`
Expected: FAIL ("activeItem is not a function" or a TypeScript import error for `activeItem`/`breadcrumb`).

- [ ] **Step 3: Write the implementation**

Append to `src/lib/nav.ts`:

```ts
/** The path without a query, a fragment or a trailing slash. */
function normalize(pathname: string): string {
  const path = pathname.split(/[?#]/)[0] || "/";
  return path.length > 1 ? path.replace(/\/+$/, "") || "/" : path;
}

/** True when `path` is `prefix` or a page below it (segment boundary). */
function under(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/** How specifically `item` matches `path`: the length of its longest matching prefix, or -1. */
function matchLength(item: NavItem, path: string): number {
  if (item.exact) return path === item.href ? item.href.length : -1;
  return Math.max(-1, ...[item.href, ...(item.also ?? [])].filter((p) => under(path, p)).map((p) => p.length));
}

type Located = { section: NavSection; group: NavGroup | null; item: NavItem };

/** The sidebar item with the longest matching prefix, with its section and group. */
function locate(nav: Nav, path: string): Located | null {
  let best: Located | null = null;
  let bestLength = -1;
  for (const section of nav.sections) {
    const candidates: { group: NavGroup | null; item: NavItem }[] = [
      ...(section.link ? [{ group: null, item: section.link }] : []),
      ...section.groups.flatMap((group) => group.items.map((item) => ({ group, item }))),
    ];
    for (const candidate of candidates) {
      const length = matchLength(candidate.item, path);
      if (length > bestLength) {
        best = { section, ...candidate };
        bestLength = length;
      }
    }
  }
  return best;
}

/**
 * The sidebar item for a page: the longest path-prefix match, so /admin/salesforce/jobs selects
 * "Salesforce jobs", /admin selects "Admin" only on the overview itself, and pages without an
 * item select their parent (/bookings/<id> selects Bookings, /admin/teams/... Sync status).
 */
export function activeItem(nav: Nav, pathname: string): NavItem | null {
  return locate(nav, normalize(pathname))?.item ?? null;
}

/**
 * The top bar breadcrumb: section, group and item ("Admin / People / Users"). The item is a link
 * unless it is the page being shown. Account pages ("API keys and apps") show their own name;
 * other pages outside the navigation show nothing.
 */
export function breadcrumb(nav: Nav, pathname: string): NavCrumb[] {
  const path = normalize(pathname);
  const crumb = (item: NavItem): NavCrumb => ({ label: item.label, href: path === item.href ? null : item.href });
  const found = locate(nav, path);
  if (found) {
    const { section, group, item } = found;
    if (!group) return [crumb(item)];
    const trail: NavCrumb[] = [];
    if (section.link) trail.push(crumb(section.link));
    else if (section.heading) trail.push({ label: section.heading, href: null });
    if (group.label) trail.push({ label: group.label, href: null });
    return [...trail, crumb(item)];
  }
  const account = nav.account.find((item) => matchLength(item, path) >= 0);
  return account ? [crumb(account)] : [];
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm exec vitest run --project unit tests/unit/nav.test.ts`
Expected: PASS (all `navFor`, `navLinks`, `activeItem` and `breadcrumb` tests).

- [ ] **Step 5: Commit**

```bash
git add src/lib/nav.ts tests/unit/nav.test.ts
git commit -m "Match the current page and build the breadcrumb from the navigation

activeItem() picks the sidebar item with the longest path prefix, so pages
without their own item select their parent; breadcrumb() names the section,
group and item for the top bar.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv"
```

### Task N3: Users page filter helper

**Files:**
- Create: `src/lib/users-filter.ts`
- Test: `tests/unit/users-filter.test.ts`

**Interfaces:**
- Consumes: `type Role` from `src/lib/permissions.ts`.
- Produces: everything under "From NAV: `src/lib/users-filter.ts`" in the contract. USERS uses it on Admin > Users.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/users-filter.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  countUserFilters,
  matchesUserFilter,
  needsAttention,
  outlookState,
  parseUserFilter,
  USER_FILTER_LABEL,
  USER_FILTERS,
  userFilterParam,
  type UserFilterRow,
} from "@/lib/users-filter";

const row = (over: Partial<UserFilterRow> = {}): UserFilterRow => ({ role: "user", isActive: true, calendar: "healthy", upcoming: 0, ...over });

// Shaped like the internal e2e seed: Mike (admin, connected), Ana (agent, connected), Bob (agent,
// broken Outlook), Carla (agent, never connected), Mara (manager, never connected) and Ivan
// (inactive agent without bookings).
const SEED: UserFilterRow[] = [
  row({ role: "admin" }),
  row(),
  row({ calendar: "broken", upcoming: 2 }),
  row({ calendar: null }),
  row({ role: "manager", calendar: null }),
  row({ isActive: false, calendar: null }),
];

describe("parseUserFilter", () => {
  it("accepts the five filters", () => {
    for (const f of USER_FILTERS) expect(parseUserFilter(f)).toBe(f);
  });

  it("falls back to all for anything else", () => {
    for (const v of [undefined, null, "", "user", "Admin", "agents", ["agent", "admin"], 3]) expect(parseUserFilter(v)).toBe("all");
  });
});

describe("needsAttention", () => {
  it.each([
    ["an active user with a healthy Outlook", row(), false],
    ["an active user with a broken Outlook", row({ calendar: "broken" }), true],
    ["an active user with a disconnected Outlook", row({ calendar: "disconnected" }), true],
    ["an active user who never connected Outlook", row({ calendar: null }), true],
    ["an inactive user who still hosts bookings", row({ isActive: false, upcoming: 3 }), true],
    ["an inactive user without bookings", row({ isActive: false, calendar: "broken" }), false],
  ])("%s: %s", (_name, r, expected) => {
    expect(needsAttention(r)).toBe(expected);
  });
});

describe("matchesUserFilter", () => {
  it("filters by role, keeping inactive users in their role", () => {
    expect(matchesUserFilter(row({ isActive: false }), "agent")).toBe(true);
    expect(matchesUserFilter(row(), "manager")).toBe(false);
    expect(matchesUserFilter(row({ role: "manager" }), "manager")).toBe(true);
    expect(matchesUserFilter(row({ role: "admin" }), "admin")).toBe(true);
    expect(matchesUserFilter(row({ role: "admin" }), "agent")).toBe(false);
    expect(matchesUserFilter(row({ role: "admin", isActive: false }), "all")).toBe(true);
  });

  it("uses needsAttention for Needs attention", () => {
    expect(matchesUserFilter(row({ calendar: "broken" }), "attention")).toBe(true);
    expect(matchesUserFilter(row(), "attention")).toBe(false);
  });
});

describe("countUserFilters", () => {
  it("counts every chip", () => {
    expect(countUserFilters(SEED)).toEqual({ all: 6, agent: 4, manager: 1, admin: 1, attention: 3 });
    expect(countUserFilters([])).toEqual({ all: 0, agent: 0, manager: 0, admin: 0, attention: 0 });
  });
});

describe("labels and parameters", () => {
  it("labels the chips in order", () => {
    expect(USER_FILTERS.map((f) => USER_FILTER_LABEL[f])).toEqual(["All", "Agents", "Managers", "Admins", "Needs attention"]);
  });

  it("puts no parameter on All", () => {
    expect(USER_FILTERS.map(userFilterParam)).toEqual([null, "agent", "manager", "admin", "attention"]);
  });
});

describe("outlookState", () => {
  it("describes each connection state in words", () => {
    expect(outlookState("healthy")).toEqual({ tone: "healthy", label: "Connected" });
    expect(outlookState("broken")).toEqual({ tone: "warning", label: "Needs reconnect" });
    expect(outlookState("disconnected")).toEqual({ tone: "danger", label: "Disconnected" });
    expect(outlookState(null)).toEqual({ tone: "neutral", label: "Not connected" });
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm exec vitest run --project unit tests/unit/users-filter.test.ts`
Expected: FAIL (cannot resolve `@/lib/users-filter`).

- [ ] **Step 3: Write the implementation**

Create `src/lib/users-filter.ts`:

```ts
import type { Role } from "@/lib/permissions";

/**
 * Role filter chips of Admin > Users (?role=). Pure, so the page and the unit tests share it.
 * "Needs attention" means an active user whose Outlook connection is not healthy (broken,
 * disconnected or never connected), or an inactive user who still hosts upcoming bookings.
 */
export const USER_FILTERS = ["all", "agent", "manager", "admin", "attention"] as const;
export type UserFilter = (typeof USER_FILTERS)[number];

export const USER_FILTER_LABEL: Record<UserFilter, string> = {
  all: "All",
  agent: "Agents",
  manager: "Managers",
  admin: "Admins",
  attention: "Needs attention",
};

export type CalendarStatus = "healthy" | "broken" | "disconnected" | null;

/** What the filter needs to know about one user. */
export type UserFilterRow = { role: Role; isActive: boolean; calendar: CalendarStatus; upcoming: number };

const ROLE_OF: Partial<Record<UserFilter, Role>> = { agent: "user", manager: "manager", admin: "admin" };

/** The filter named by a ?role= value; "all" for a missing, repeated or unknown value. */
export function parseUserFilter(value: unknown): UserFilter {
  return typeof value === "string" && (USER_FILTERS as readonly string[]).includes(value) ? (value as UserFilter) : "all";
}

export function needsAttention(row: UserFilterRow): boolean {
  return row.isActive ? row.calendar !== "healthy" : row.upcoming > 0;
}

export function matchesUserFilter(row: UserFilterRow, filter: UserFilter): boolean {
  if (filter === "all") return true;
  if (filter === "attention") return needsAttention(row);
  return row.role === ROLE_OF[filter];
}

/** How many rows each chip shows. */
export function countUserFilters(rows: readonly UserFilterRow[]): Record<UserFilter, number> {
  const counts = Object.fromEntries(USER_FILTERS.map((f) => [f, 0])) as Record<UserFilter, number>;
  for (const row of rows) {
    for (const f of USER_FILTERS) if (matchesUserFilter(row, f)) counts[f]++;
  }
  return counts;
}

/** The ?role= value of a filter: null for "all", which needs none. */
export function userFilterParam(filter: UserFilter): string | null {
  return filter === "all" ? null : filter;
}

export type OutlookTone = "healthy" | "warning" | "danger" | "neutral";

/** How Admin > Users shows a user's Outlook connection (tone for StatusDot, and its words). */
export function outlookState(calendar: CalendarStatus): { tone: OutlookTone; label: string } {
  switch (calendar) {
    case "healthy":
      return { tone: "healthy", label: "Connected" };
    case "broken":
      return { tone: "warning", label: "Needs reconnect" };
    case "disconnected":
      return { tone: "danger", label: "Disconnected" };
    default:
      return { tone: "neutral", label: "Not connected" };
  }
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm exec vitest run --project unit tests/unit/users-filter.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/users-filter.ts tests/unit/users-filter.test.ts
git commit -m "Add the Admin > Users role filter helper

Decides which users each chip (All, Agents, Managers, Admins, Needs
attention) shows and counts them, and words the Outlook state.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv"
```

### Task N4: NAV verification

- [ ] **Step 1: Run the checks**

```bash
pnpm test:unit && pnpm typecheck && pnpm lint
```

Expected: all pass, no lint warnings in the new files.

- [ ] **Step 2: Report**

Report the branch (`ui-nav`), its head commit, and that the contract under "From NAV" is implemented unchanged. If a name had to change, stop and report it instead of continuing: SHELL and USERS depend on these names.

---
## Group KIT (parallel): tokens and shared components

Worktree: `/home/user/btcbookings/.claude/worktrees/ui-kit`, branch `ui-kit` from `ui-refresh`. Internal e2e database `btc_ui_kit_e2e`, port 3851 (Task K7 only).

Unit tests run in Node without a DOM. Components that render on the server are tested with `renderToStaticMarkup` from `react-dom/server` in `.ts` test files (`React.createElement`, no JSX, because the unit project includes `tests/unit/**/*.test.ts`). Interactive behaviour (Menu keyboard, focus) is covered by the SHELL and USERS e2e tests, which use these components.

### Task K1: Tokens

**Files:**
- Modify: `src/app/globals.css` (the `:root` block and the `@theme inline` block)
- Modify: `src/theme/brand.ts`
- Test: `tests/unit/brand-tokens.test.ts`

**Interfaces:**
- Produces: Tailwind classes `bg-primary-tint`, `bg-hover-tint`, `shadow-card`, `shadow-overlay`, `rounded-card`; `brand.colors.primaryTint`, `brand.colors.hoverTint`, `brand.shadows.card`, `brand.shadows.overlay`, `brand.radiusCard`.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/brand-tokens.test.ts`:

```ts
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { brand } from "@/theme/brand";

/** globals.css says its values mirror src/theme/brand.ts; this keeps the two in step. */
const css = readFileSync(path.resolve(import.meta.dirname, "../../src/app/globals.css"), "utf8");
const cssVar = (name: string): string | undefined => css.match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1]?.trim();
const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

describe("brand tokens", () => {
  it("defines every brand.ts colour in globals.css with the same value", () => {
    for (const [key, value] of Object.entries(brand.colors)) {
      expect(cssVar(`btc-${kebab(key)}`)?.toLowerCase(), key).toBe(value.toLowerCase());
    }
  });

  it("defines the shadows and radii in both files", () => {
    expect(cssVar("btc-shadow-card")).toBe(brand.shadows.card);
    expect(cssVar("btc-shadow-overlay")).toBe(brand.shadows.overlay);
    expect(cssVar("btc-radius")).toBe(brand.radius);
    expect(cssVar("btc-radius-card")).toBe(brand.radiusCard);
  });

  it("exposes the new tokens to Tailwind", () => {
    for (const line of [
      "--color-primary-tint: var(--btc-primary-tint);",
      "--color-hover-tint: var(--btc-hover-tint);",
      "--shadow-card: var(--btc-shadow-card);",
      "--shadow-overlay: var(--btc-shadow-overlay);",
      "--radius-card: var(--btc-radius-card);",
    ]) {
      expect(css).toContain(line);
    }
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm exec vitest run --project unit tests/unit/brand-tokens.test.ts`
Expected: FAIL. The first test passes (today's colours already match); the second fails with "Cannot read properties of undefined (reading 'card')"; the third fails on `--color-primary-tint`.

- [ ] **Step 3: Add the tokens**

In `src/theme/brand.ts`, replace

```ts
    success: "#15803D",
    warning: "#B45309",
    danger: "#B91C1C",
  },
```

with

```ts
    success: "#15803D",
    warning: "#B45309",
    danger: "#B91C1C",
    primaryTint: "#E8F1F9", // Selected navigation item and option. BTC Blue text on it: 5.3:1.
    hoverTint: "#EEF3F8", // Hover and focus tint of navigation items, menu items and table rows. Muted text on it: 6.9:1.
  },
  // Cool blue (navy based) shadows: cards, and floating panels (menus, dialogs).
  shadows: {
    card: "0 1px 2px rgb(11 61 102 / 0.06), 0 2px 6px rgb(11 61 102 / 0.08)",
    overlay: "0 18px 48px rgb(11 61 102 / 0.14)",
  },
```

and replace

```ts
  radius: "0.75rem",
} as const;
```

with

```ts
  radius: "0.75rem",
  radiusCard: "1rem",
} as const;
```

In `src/app/globals.css`, replace

```css
  --btc-danger: #b91c1c;
  --btc-radius: 0.75rem;
}
```

with

```css
  --btc-danger: #b91c1c;
  --btc-primary-tint: #e8f1f9;
  --btc-hover-tint: #eef3f8;
  --btc-shadow-card: 0 1px 2px rgb(11 61 102 / 0.06), 0 2px 6px rgb(11 61 102 / 0.08);
  --btc-shadow-overlay: 0 18px 48px rgb(11 61 102 / 0.14);
  --btc-radius: 0.75rem;
  --btc-radius-card: 1rem;
}
```

and replace

```css
  --color-danger: var(--btc-danger);
  --radius-brand: var(--btc-radius);
```

with

```css
  --color-danger: var(--btc-danger);
  --color-primary-tint: var(--btc-primary-tint);
  --color-hover-tint: var(--btc-hover-tint);
  --shadow-card: var(--btc-shadow-card);
  --shadow-overlay: var(--btc-shadow-overlay);
  --radius-brand: var(--btc-radius);
  --radius-card: var(--btc-radius-card);
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm exec vitest run --project unit tests/unit/brand-tokens.test.ts && pnpm typecheck`
Expected: PASS; typecheck clean (nothing iterates `brand.colors` with a fixed key list; if typecheck reports one, add the two keys there).

- [ ] **Step 5: Commit**

```bash
git add src/app/globals.css src/theme/brand.ts tests/unit/brand-tokens.test.ts
git commit -m "Add the selected and hover tints, card and overlay shadows and the card radius

New tokens for the UI refresh, in globals.css and brand.ts together, with a
unit test that keeps the two files in step.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv"
```

### Task K2: Icon set

**Files:**
- Create: `src/components/ui/icons.tsx`
- Test: `tests/unit/icons.test.ts`

**Interfaces:**
- Produces: `IconName`, `ICON_NAMES`, `Icon({ name, className?, strokeWidth? })`. Must contain every `NavIconName` from the NAV contract.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/icons.test.ts`:

```ts
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Icon, ICON_NAMES } from "@/components/ui/icons";

// The navigation icons named in src/lib/nav.ts (NavIconName). The sidebar passes item.icon here.
const NAV_ICONS = [
  "dashboard", "bookings", "pages", "availability", "teams", "admin", "users", "timeOff", "homeRouting",
  "leadRouting", "import", "integrations", "salesforceJobs", "sync", "webhooks", "settings", "audit", "errors", "key",
];
const CONTROL_ICONS = ["menu", "close", "search", "copy", "check", "chevronDown", "chevronUpDown", "more", "externalLink", "signOut"];

describe("Icon", () => {
  it("has every navigation and control icon", () => {
    expect([...ICON_NAMES].sort()).toEqual([...NAV_ICONS, ...CONTROL_ICONS].sort());
  });

  it("renders a decorative stroke svg for each name", () => {
    for (const name of ICON_NAMES) {
      const html = renderToStaticMarkup(createElement(Icon, { name }));
      expect(html, name).toMatch(/^<svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor"/);
      expect(html, name).toMatch(/<(path|circle|rect)\b/);
    }
  });

  it("takes a class name and a stroke width", () => {
    const html = renderToStaticMarkup(createElement(Icon, { name: "menu", className: "size-6", strokeWidth: 2 }));
    expect(html).toContain('stroke-width="2"');
    expect(html).toContain('class="size-5 shrink-0 size-6"');
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm exec vitest run --project unit tests/unit/icons.test.ts`
Expected: FAIL (cannot resolve `@/components/ui/icons`).

- [ ] **Step 3: Write the implementation**

Create `src/components/ui/icons.tsx`:

```tsx
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

/**
 * Stroke icons on a 24 px grid for the sidebar and controls. Always decorative (aria-hidden):
 * pair each one with visible text or an accessible name on the control.
 */
const PATHS = {
  // Navigation (the names match NavIconName in src/lib/nav.ts).
  dashboard: <path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z" />,
  bookings: (
    <>
      <rect x="3" y="5" width="18" height="16" rx="2" />
      <path d="M16 3v4M8 3v4M3 10h18" />
    </>
  ),
  pages: (
    <>
      <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" />
      <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />
    </>
  ),
  availability: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  teams: (
    <>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M2.5 20a6.5 6.5 0 0 1 13 0" />
      <path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14.5a6.5 6.5 0 0 1 3.5 5.5" />
    </>
  ),
  admin: <path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z" />,
  users: (
    <>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21a8 8 0 0 1 16 0" />
    </>
  ),
  timeOff: (
    <>
      <rect x="3" y="5" width="18" height="16" rx="2" />
      <path d="M16 3v4M8 3v4M3 10h18M10 14l4 4M14 14l-4 4" />
    </>
  ),
  homeRouting: (
    <>
      <path d="M12 21V3" />
      <path d="M5 6h11l3 3-3 3H5z" />
    </>
  ),
  leadRouting: (
    <>
      <circle cx="6" cy="5" r="2" />
      <circle cx="6" cy="19" r="2" />
      <circle cx="18" cy="9" r="2" />
      <path d="M6 7v10M18 11a6 6 0 0 1-6 6H8" />
    </>
  ),
  import: (
    <>
      <path d="M12 3v12M7 10l5 5 5-5" />
      <path d="M4 17v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" />
    </>
  ),
  integrations: (
    <>
      <path d="M9 2v5M15 2v5" />
      <path d="M6 7h12v4a6 6 0 0 1-12 0z" />
      <path d="M12 17v5" />
    </>
  ),
  salesforceJobs: <path d="M7 18a5 5 0 0 1-.5-9.97A6 6 0 0 1 18 9a4.5 4.5 0 0 1-.5 9z" />,
  sync: (
    <>
      <path d="M20 11a8 8 0 0 0-14.3-4.9L4 8" />
      <path d="M4 3v5h5" />
      <path d="M4 13a8 8 0 0 0 14.3 4.9L20 16" />
      <path d="M20 21v-5h-5" />
    </>
  ),
  webhooks: <path d="M13 2L4 14h7l-1 8 9-12h-7z" />,
  settings: (
    <>
      <path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0" />
      <circle cx="16" cy="6" r="2" />
      <circle cx="10" cy="12" r="2" />
      <circle cx="18" cy="18" r="2" />
    </>
  ),
  audit: (
    <>
      <rect x="5" y="4" width="14" height="17" rx="2" />
      <path d="M9 4V3h6v1M9 10h6M9 14h6M9 18h4" />
    </>
  ),
  errors: (
    <>
      <path d="M12 3l9.5 17h-19z" />
      <path d="M12 10v4M12 17.5v.5" />
    </>
  ),
  key: (
    <>
      <circle cx="8" cy="15" r="4" />
      <path d="M11 12l9-9M17 6l3 3" />
    </>
  ),
  // Controls.
  menu: <path d="M4 7h16M4 12h16M4 17h16" />,
  close: <path d="M6 6l12 12M18 6L6 18" />,
  search: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-3.5-3.5" />
    </>
  ),
  copy: (
    <>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15V5a2 2 0 0 1 2-2h10" />
    </>
  ),
  check: <path d="M5 13l4 4L19 7" />,
  chevronDown: <path d="M6 9l6 6 6-6" />,
  chevronUpDown: <path d="M8 9l4-4 4 4M8 15l4 4 4-4" />,
  more: (
    <>
      <circle cx="5" cy="12" r="1" />
      <circle cx="12" cy="12" r="1" />
      <circle cx="19" cy="12" r="1" />
    </>
  ),
  externalLink: <path d="M15 3h6v6M10 14L21 3M21 14v7H3V3h7" />,
  signOut: (
    <>
      <path d="M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4" />
      <path d="M10 17l-5-5 5-5M5 12h11" />
    </>
  ),
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof PATHS;

export const ICON_NAMES = Object.keys(PATHS) as IconName[];

export function Icon({ name, className, strokeWidth = 1.8 }: { name: IconName; className?: string; strokeWidth?: number }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn("size-5 shrink-0", className)}
    >
      {PATHS[name]}
    </svg>
  );
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm exec vitest run --project unit tests/unit/icons.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/components/ui/icons.tsx tests/unit/icons.test.ts
git commit -m "Add the stroke icon set for the sidebar and controls

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv"
```

### Task K3: Avatar and StatusDot

**Files:**
- Create: `src/lib/initials.ts`, `src/components/ui/Avatar.tsx`, `src/components/ui/StatusDot.tsx`
- Test: `tests/unit/initials.test.ts`, `tests/unit/status-dot.test.ts`

**Interfaces:**
- Produces: `initials(name)`, `Avatar`, `StatusDot`, `StatusTone` (see the contract).

- [ ] **Step 1: Write the failing tests**

Create `tests/unit/initials.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { initials } from "@/lib/initials";

describe("initials", () => {
  it.each([
    ["Ana Lopez", "AL"],
    ["Ana María Lopez", "AL"],
    ["mike", "M"],
    ["  Mara   Manager  ", "MM"],
    ["Élodie Durand", "ÉD"],
    ["", "?"],
    ["   ", "?"],
  ])("%s gives %s", (name, expected) => {
    expect(initials(name)).toBe(expected);
  });
});
```

Create `tests/unit/status-dot.test.ts`:

```ts
import { jsx } from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { StatusDot } from "@/components/ui/StatusDot";

describe("StatusDot", () => {
  it("always shows the label as text next to a decorative dot", () => {
    const html = renderToStaticMarkup(jsx(StatusDot, { tone: "warning", children: "Needs reconnect" }));
    expect(html).toContain('<span aria-hidden="true" class="size-2 shrink-0 rounded-full bg-warning"></span>Needs reconnect');
    expect(html).toContain("text-warning");
  });

  it("has a dot colour for every tone", () => {
    for (const tone of ["healthy", "warning", "danger", "neutral"] as const) {
      expect(renderToStaticMarkup(jsx(StatusDot, { tone, children: "x" })), tone).toMatch(/rounded-full bg-[a-z]/);
    }
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm exec vitest run --project unit tests/unit/initials.test.ts tests/unit/status-dot.test.ts`
Expected: FAIL (modules not found).

- [ ] **Step 3: Write the implementation**

Create `src/lib/initials.ts`:

```ts
/** Initials of the first and last word of a name ("Ana María Lopez" gives "AL"), or "?" for an empty name. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "?";
  const first = (w: string) => Array.from(w)[0]?.toUpperCase() ?? "";
  return words.length === 1 ? first(words[0]) : first(words[0]) + first(words[words.length - 1]);
}
```

Create `src/components/ui/Avatar.tsx`:

```tsx
import Image from "next/image";
import { initials } from "@/lib/initials";
import { cn } from "@/lib/cn";

const SIZES = {
  sm: { box: "size-8 text-xs", px: 32 },
  md: { box: "size-9 text-[13px]", px: 36 },
} as const;

/**
 * A person's photo, or their initials on a tint. Decorative (aria-hidden): always shown next to
 * the person's name. `muted` greys it out, for example for an inactive user.
 */
export function Avatar({
  name,
  photoUrl = null,
  size = "md",
  muted = false,
  className,
}: {
  name: string;
  photoUrl?: string | null;
  size?: "sm" | "md";
  muted?: boolean;
  className?: string;
}) {
  const s = SIZES[size];
  return (
    <span
      aria-hidden="true"
      className={cn("grid shrink-0 place-items-center overflow-hidden rounded-full font-bold", s.box, muted ? "bg-surface-alt text-muted" : "bg-primary-tint text-navy", className)}
    >
      {photoUrl ? <Image src={photoUrl} alt="" width={s.px} height={s.px} unoptimized className="size-full object-cover" /> : initials(name)}
    </span>
  );
}
```

Create `src/components/ui/StatusDot.tsx`:

```tsx
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

export type StatusTone = "healthy" | "warning" | "danger" | "neutral";

const DOT: Record<StatusTone, string> = {
  healthy: "bg-success",
  warning: "bg-warning",
  danger: "bg-danger",
  neutral: "bg-muted/40",
};

const TEXT: Record<StatusTone, string> = {
  healthy: "text-ink",
  warning: "font-semibold text-warning",
  danger: "font-semibold text-danger",
  neutral: "text-muted",
};

/** A coloured dot and a text label. The label carries the meaning; the dot is decorative. */
export function StatusDot({ tone, children, className }: { tone: StatusTone; children: ReactNode; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2 text-sm", TEXT[tone], className)}>
      <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", DOT[tone])} />
      {children}
    </span>
  );
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm exec vitest run --project unit tests/unit/initials.test.ts tests/unit/status-dot.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/initials.ts src/components/ui/Avatar.tsx src/components/ui/StatusDot.tsx tests/unit/initials.test.ts tests/unit/status-dot.test.ts
git commit -m "Add Avatar and StatusDot components

Avatar shows a photo or initials on a tint; StatusDot pairs a coloured dot
with a text label so state is never shown by colour alone.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv"
```

### Task K4: FilterChips

**Files:**
- Create: `src/lib/query-href.ts`, `src/components/ui/FilterChips.tsx`
- Test: `tests/unit/query-href.test.ts`

**Interfaces:**
- Produces: `hrefWith(basePath, params)`, `FilterChips`, `FilterChip`.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/query-href.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { hrefWith } from "@/lib/query-href";

describe("hrefWith", () => {
  it("returns the path alone without values", () => {
    expect(hrefWith("/admin/users", {})).toBe("/admin/users");
    expect(hrefWith("/admin/users", { q: "", role: null, x: undefined })).toBe("/admin/users");
  });

  it("adds the non-empty values in order, encoded", () => {
    expect(hrefWith("/admin/users", { q: "ana lopez", role: "agent" })).toBe("/admin/users?q=ana+lopez&role=agent");
    expect(hrefWith("/admin/users", { role: "admin", q: "a&b=c" })).toBe("/admin/users?role=admin&q=a%26b%3Dc");
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm exec vitest run --project unit tests/unit/query-href.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Write the implementation**

Create `src/lib/query-href.ts`:

```ts
/** `basePath` with the non-empty `params` as a query string, in the order given. */
export function hrefWith(basePath: string, params: Record<string, string | null | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value) query.set(key, value);
  }
  const qs = query.toString();
  return qs ? `${basePath}?${qs}` : basePath;
}
```

Create `src/components/ui/FilterChips.tsx`:

```tsx
import Link from "next/link";
import { hrefWith } from "@/lib/query-href";
import { cn } from "@/lib/cn";

export type FilterChip = {
  /** The parameter value this chip sets, or null for the chip that removes it ("All"). */
  value: string | null;
  label: string;
  count?: number;
};

/**
 * A row of links that each set one query parameter (for example ?role=), keeping the other
 * parameters in `params` (for example the search text). The selected chip has
 * aria-current="true". Each link's accessible name is its label and count ("Agents 4").
 */
export function FilterChips({
  label,
  param,
  chips,
  selected,
  basePath,
  params = {},
  className,
}: {
  label: string;
  param: string;
  chips: FilterChip[];
  selected: string | null;
  basePath: string;
  params?: Record<string, string | null | undefined>;
  className?: string;
}) {
  return (
    <div role="group" aria-label={label} className={cn("flex flex-wrap gap-1 rounded-xl border border-border bg-surface p-1", className)}>
      {chips.map((chip) => {
        const current = chip.value === selected;
        return (
          <Link
            key={chip.value ?? ""}
            href={hrefWith(basePath, { ...params, [param]: chip.value })}
            aria-current={current ? "true" : undefined}
            aria-label={chip.count === undefined ? undefined : `${chip.label} ${chip.count}`}
            className={cn(
              "inline-flex min-h-10 items-center gap-1.5 rounded-lg px-3.5 text-sm font-semibold transition-colors",
              current ? "bg-navy text-white" : "text-muted hover:bg-hover-tint hover:text-navy",
            )}
          >
            {chip.label}
            {chip.count === undefined ? null : (
              <span className={cn("rounded-full px-1.5 text-xs tabular-nums", current ? "bg-white/20 text-white" : "bg-surface-alt text-muted")}>{chip.count}</span>
            )}
          </Link>
        );
      })}
    </div>
  );
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm exec vitest run --project unit tests/unit/query-href.test.ts && pnpm typecheck`
Expected: PASS; typecheck clean.

- [ ] **Step 5: Commit**

```bash
git add src/lib/query-href.ts src/components/ui/FilterChips.tsx tests/unit/query-href.test.ts
git commit -m "Add FilterChips, a row of links that set one query parameter

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv"
```

### Task K5: Menu, focus trap and ActionForm additions

**Files:**
- Create: `src/components/ui/menu-keys.ts`, `src/components/ui/focus-trap.ts`, `src/components/ui/Menu.tsx`
- Modify: `src/components/ui/Form.tsx` (`ActionForm` gains `toastErrors` and `role`)
- Test: `tests/unit/menu-keys.test.ts`

**Interfaces:**
- Consumes: `ActionForm`, `useFormState` (`src/components/ui/Form.tsx`), `buttonClass` (`src/components/ui/Button.tsx`), `FormAction` (`src/lib/form-state.ts`).
- Produces: `Menu`, `MenuItem`, `MenuLink`, `MenuActionItem`, `MenuPostItem`, `MenuSeparator`, `MenuItemTone`, `nextMenuIndex`, `trapTab`; `ActionForm` props `toastErrors?: boolean`, `role?: "none"`.

Behaviour (spec section 3): the trigger has `aria-haspopup="menu"` and `aria-expanded`; Enter, Space and ArrowDown open it on the first item, ArrowUp on the last; ArrowDown and ArrowUp move and wrap, Home and End jump; Esc closes and returns focus to the trigger; Tab closes; a pointer press outside closes. The panel is `position: fixed` next to the trigger (below it when it fits, else above), so table scroll containers do not clip it, and it stays mounted while closed (`hidden`), so server action forms inside keep their pending state and toasts. Choosing an item closes the menu and returns focus to the trigger (links that navigate do not). A server action item reports success and errors as toasts, because the menu closes. Do not put a `Menu` inside an element with `transform`, `filter` or `backdrop-filter` (they would become the panel's containing block).

- [ ] **Step 1: Write the failing test**

Create `tests/unit/menu-keys.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { nextMenuIndex } from "@/components/ui/menu-keys";

describe("nextMenuIndex", () => {
  it("moves down and up, wrapping", () => {
    expect(nextMenuIndex("ArrowDown", 0, 3)).toBe(1);
    expect(nextMenuIndex("ArrowDown", 2, 3)).toBe(0);
    expect(nextMenuIndex("ArrowUp", 1, 3)).toBe(0);
    expect(nextMenuIndex("ArrowUp", 0, 3)).toBe(2);
  });

  it("starts at the first or last item when none has focus", () => {
    expect(nextMenuIndex("ArrowDown", -1, 3)).toBe(0);
    expect(nextMenuIndex("ArrowUp", -1, 3)).toBe(2);
  });

  it("jumps with Home and End", () => {
    expect(nextMenuIndex("Home", 2, 4)).toBe(0);
    expect(nextMenuIndex("End", 0, 4)).toBe(3);
  });

  it("ignores other keys and empty menus", () => {
    expect(nextMenuIndex("a", 0, 3)).toBeNull();
    expect(nextMenuIndex("Enter", 0, 3)).toBeNull();
    expect(nextMenuIndex("ArrowDown", -1, 0)).toBeNull();
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm exec vitest run --project unit tests/unit/menu-keys.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Write `menu-keys.ts` and `focus-trap.ts`**

Create `src/components/ui/menu-keys.ts`:

```ts
/**
 * The item a key moves focus to in a menu of `count` items, or null when the key does not move
 * focus. ArrowDown and ArrowUp wrap; Home and End jump. `current` is -1 when no item has focus.
 */
export function nextMenuIndex(key: string, current: number, count: number): number | null {
  if (count <= 0) return null;
  switch (key) {
    case "ArrowDown":
      return current < 0 ? 0 : (current + 1) % count;
    case "ArrowUp":
      return current < 0 ? count - 1 : (current - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}
```

Create `src/components/ui/focus-trap.ts`:

```ts
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]';

/**
 * Keeps Tab and Shift+Tab inside `container` (a modal dialog or drawer), wrapping at either end.
 * Call it from the container's keydown handler. Elements that are hidden or have tabindex -1
 * (for example the items of a closed menu) are skipped; focus on one of those moves to the first
 * (Tab) or last (Shift+Tab) element.
 */
export function trapTab(e: { key: string; shiftKey: boolean; preventDefault(): void }, container: HTMLElement): void {
  if (e.key !== "Tab") return;
  const items = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.tabIndex >= 0 && el.getClientRects().length > 0);
  if (!items.length) {
    e.preventDefault();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement as HTMLElement | null;
  const known = active ? items.includes(active) : false;
  if (e.shiftKey && (!known || active === first)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && (!known || active === last)) {
    e.preventDefault();
    first.focus();
  }
}
```

- [ ] **Step 4: Add the ActionForm props**

In `src/components/ui/Form.tsx`, replace the `ActionForm` function from its signature through `const toasted = Boolean(toast);` with:

```tsx
export function ActionForm({
  action,
  children,
  className,
  showStatus = true,
  toastErrors = false,
  role,
  "aria-label": ariaLabel,
  id,
}: {
  action: FormAction;
  children: ReactNode;
  className?: string;
  showStatus?: boolean;
  /** Also send error messages to the toast region: for forms hidden after submitting (menu items). */
  toastErrors?: boolean;
  /** "none" for a form that only wraps a menu item. */
  role?: "none";
  "aria-label"?: string;
  id?: string;
}) {
  // Success goes to the page-level toast region when present; errors stay next to the form
  // unless toastErrors is set. The toast is pushed when the action resolves (not in an effect)
  // so it still appears when revalidation removes this form, e.g. a table row that no longer
  // matches a filter.
  const toast = useToast();
  const run = useCallback(
    async (prev: ActionState, fd: FormData) => {
      const result = await action(prev, fd);
      if (toast && result.message) {
        if (result.status === "success") toast.push(result.message);
        else if (toastErrors && result.status === "error") toast.push(result.message, "error");
      }
      return result;
    },
    [action, toast, toastErrors],
  );
  const [state, formAction, pending] = useActionState(run, IDLE);
  const toasted = Boolean(toast);
```

and replace the opening form tag

```tsx
      <form id={id} action={formAction} onSubmit={onSubmit} className={cn(className)} aria-label={ariaLabel} noValidate>
```

with

```tsx
      <form id={id} role={role} action={formAction} onSubmit={onSubmit} className={cn(className)} aria-label={ariaLabel} noValidate>
```

- [ ] **Step 5: Write the Menu**

Create `src/components/ui/Menu.tsx`:

```tsx
"use client";

import Link from "next/link";
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { buttonClass } from "@/components/ui/Button";
import { ActionForm, useFormState } from "@/components/ui/Form";
import { nextMenuIndex } from "@/components/ui/menu-keys";
import type { FormAction } from "@/lib/form-state";
import { cn } from "@/lib/cn";

type MenuApi = { close: (returnFocus: boolean) => void };
const MenuContext = createContext<MenuApi>({ close: () => {} });

const TONES = { default: "text-ink", danger: "font-semibold text-danger" } as const;
export type MenuItemTone = keyof typeof TONES;

/** Menu items are at least 44 px tall; the focused item has the hover tint. */
function itemClass(tone: MenuItemTone): string {
  return cn(
    "flex min-h-11 w-full items-center gap-2 rounded-lg px-3 text-left text-sm transition-colors",
    "hover:bg-hover-tint focus:bg-hover-tint aria-disabled:cursor-not-allowed aria-disabled:opacity-60",
    TONES[tone],
  );
}

function menuItems(list: HTMLElement | null): HTMLElement[] {
  return list ? Array.from(list.querySelectorAll<HTMLElement>('[role="menuitem"]')) : [];
}

/**
 * A button that opens a menu of actions (WAI-ARIA menu button). See Task K5 of
 * docs/superpowers/plans/2026-12-03-ui-refresh.md for the keyboard behaviour. The panel is
 * fixed-positioned next to the trigger and stays mounted while closed (hidden), so server action
 * forms inside keep their pending state and their toasts.
 */
export function Menu({
  label,
  trigger,
  triggerClassName,
  align = "end",
  header,
  panelClassName,
  children,
}: {
  /** Accessible name of the trigger and the menu, for a trigger without text ("More actions for Ana Lopez"). */
  label?: string;
  trigger: ReactNode;
  triggerClassName?: string;
  /** Which edges of the panel and the trigger line up. */
  align?: "start" | "end";
  /** Content above the items, outside the menu role (for example a name and email). */
  header?: ReactNode;
  panelClassName?: string;
  children: ReactNode;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const focusOnOpen = useRef<"first" | "last">("first");

  const close = useCallback((returnFocus: boolean) => {
    setOpen(false);
    if (returnFocus) buttonRef.current?.focus();
  }, []);
  const api = useMemo(() => ({ close }), [close]);

  // Places the panel below the trigger when it fits, else above, inside the window.
  const place = useCallback(() => {
    const button = buttonRef.current;
    const panel = panelRef.current;
    if (!button || !panel) return;
    const b = button.getBoundingClientRect();
    const margin = 8;
    const gap = 4;
    const width = panel.offsetWidth;
    const height = panel.offsetHeight;
    const fitsBelow = b.bottom + gap + height <= window.innerHeight - margin;
    const top = fitsBelow ? b.bottom + gap : Math.max(margin, b.top - gap - height);
    const preferred = align === "end" ? b.right - width : b.left;
    const left = Math.min(Math.max(margin, preferred), Math.max(margin, window.innerWidth - width - margin));
    panel.style.top = `${top}px`;
    panel.style.left = `${left}px`;
  }, [align]);

  // Before paint: position the panel, then focus the first or last item.
  useLayoutEffect(() => {
    if (!open) return;
    place();
    const items = menuItems(listRef.current);
    (focusOnOpen.current === "last" ? items[items.length - 1] : items[0])?.focus();
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      close(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, close, place]);

  function show(focus: "first" | "last") {
    focusOnOpen.current = focus;
    setOpen(true);
  }

  function onTriggerKeyDown(e: KeyboardEvent<HTMLButtonElement>) {
    if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      show("first");
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      show("last");
    }
  }

  function onMenuKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Escape") {
      // Also keeps a surrounding <dialog> (the menu drawer) from closing.
      e.preventDefault();
      e.stopPropagation();
      close(true);
      return;
    }
    if (e.key === "Tab") {
      close(false);
      return;
    }
    const items = menuItems(listRef.current);
    const next = nextMenuIndex(e.key, items.indexOf(document.activeElement as HTMLElement), items.length);
    if (next === null) return;
    e.preventDefault();
    items[next]?.focus();
  }

  return (
    <MenuContext value={api}>
      <button
        ref={buttonRef}
        type="button"
        id={`${id}-button`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={`${id}-menu`}
        aria-label={label}
        onClick={() => (open ? close(false) : show("first"))}
        onKeyDown={onTriggerKeyDown}
        className={triggerClassName ?? buttonClass("secondary", "sm")}
      >
        {trigger}
      </button>
      <div ref={panelRef} hidden={!open} className={cn("fixed left-0 top-0 z-50 w-64 rounded-xl border border-border bg-surface p-1.5 text-left shadow-overlay", panelClassName)}>
        {header}
        <div
          ref={listRef}
          id={`${id}-menu`}
          role="menu"
          aria-label={label}
          aria-labelledby={label ? undefined : `${id}-button`}
          onKeyDown={onMenuKeyDown}
          className="flex flex-col gap-0.5"
        >
          {children}
        </div>
      </div>
    </MenuContext>
  );
}

/** A menu item that runs `onSelect` (for example opening a dialog). Focus returns to the trigger first. */
export function MenuItem({ onSelect, tone = "default", children }: { onSelect: () => void; tone?: MenuItemTone; children: ReactNode }) {
  const { close } = useContext(MenuContext);
  return (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      className={itemClass(tone)}
      onClick={() => {
        close(true);
        onSelect();
      }}
    >
      {children}
    </button>
  );
}

/** A menu item that is a link. `newTab` opens it in a new tab and says so to screen readers. */
export function MenuLink({ href, newTab = false, children }: { href: string; newTab?: boolean; children: ReactNode }) {
  const { close } = useContext(MenuContext);
  if (newTab) {
    return (
      <a href={href} target="_blank" rel="noopener" role="menuitem" tabIndex={-1} className={itemClass("default")} onClick={() => close(true)}>
        {children}
        <span className="sr-only"> (opens in a new tab)</span>
      </a>
    );
  }
  return (
    <Link href={href} role="menuitem" tabIndex={-1} className={itemClass("default")} onClick={() => close(false)}>
      {children}
    </Link>
  );
}

function MenuSubmit({ tone, pendingLabel, children }: { tone: MenuItemTone; pendingLabel: string; children: ReactNode }) {
  const { pending } = useFormState();
  const { close } = useContext(MenuContext);
  return (
    <button
      type="submit"
      role="menuitem"
      tabIndex={-1}
      aria-disabled={pending || undefined}
      className={itemClass(tone)}
      onClick={(e) => {
        if (pending) {
          e.preventDefault();
          return;
        }
        close(true);
      }}
    >
      {pending ? pendingLabel : children}
    </button>
  );
}

/**
 * A menu item that runs a server action. The menu closes when it is chosen; the form stays
 * mounted, so the result arrives as a toast (success and errors).
 */
export function MenuActionItem({
  action,
  hidden,
  pendingLabel = "Saving…",
  tone = "default",
  children,
}: {
  action: FormAction;
  hidden?: Record<string, string>;
  pendingLabel?: string;
  tone?: MenuItemTone;
  children: ReactNode;
}) {
  return (
    <ActionForm action={action} role="none" showStatus={false} toastErrors>
      {hidden ? Object.entries(hidden).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />) : null}
      <MenuSubmit tone={tone} pendingLabel={pendingLabel}>
        {children}
      </MenuSubmit>
    </ActionForm>
  );
}

/** A menu item that posts a plain form, such as Sign out (POST /api/auth/logout). */
export function MenuPostItem({ action, tone = "default", children }: { action: string; tone?: MenuItemTone; children: ReactNode }) {
  return (
    <form action={action} method="post" role="none">
      <button type="submit" role="menuitem" tabIndex={-1} className={itemClass(tone)}>
        {children}
      </button>
    </form>
  );
}

export function MenuSeparator() {
  return <div role="separator" className="my-1 h-px bg-border" />;
}
```

- [ ] **Step 6: Run the tests and checks**

Run: `pnpm exec vitest run --project unit tests/unit/menu-keys.test.ts && pnpm typecheck && pnpm lint`
Expected: PASS; no type or lint errors. If `react-hooks` lint flags something in `Menu.tsx`, fix the code (do not disable the rule) and keep the behaviour described above.

- [ ] **Step 7: Commit**

```bash
git add src/components/ui/menu-keys.ts src/components/ui/focus-trap.ts src/components/ui/Menu.tsx src/components/ui/Form.tsx tests/unit/menu-keys.test.ts
git commit -m "Add a keyboard-accessible Menu and a shared Tab trap

Menu is a WAI-ARIA menu button whose panel stays mounted while closed, so
server action items keep their pending state and toasts; ActionForm can now
send errors to the toast region and wrap a menu item (role none). trapTab()
keeps Tab inside a modal container.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv"
```

### Task K6: Refreshed Card, Table, Badge and PageHeader

**Files:**
- Modify: `src/components/ui/Card.tsx`, `src/components/ui/Table.tsx`, `src/components/ui/Badge.tsx`, `src/components/ui/PageHeader.tsx`
- Test: `tests/unit/ui-refresh.test.ts`

**Interfaces:**
- Produces: the same components with the same props. Card: 16 px radius (`rounded-card`) and `shadow-card`. Table: uppercase small headings without a fill, comfortable rows (`py-3.5`), hover tint, wider first and last cell padding. Badge: pill with a little more padding; tones unchanged. PageHeader: refreshed spacing; its breadcrumb nav is `aria-label="Page breadcrumb"`.

- [ ] **Step 1: Check callers for conflicting classes**

Run: `grep -rnE '<Card[^>]*className="[^"]*(rounded|shadow)' src`
Expected: no output. If a caller sets its own radius or shadow on `Card`, note the file in the commit message and leave the caller alone (it keeps its own look).

- [ ] **Step 2: Write the failing test**

Create `tests/unit/ui-refresh.test.ts`:

```ts
import { createElement } from "react";
import { jsx } from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Card } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { TD, TH, THead, TR } from "@/components/ui/Table";

describe("refreshed components", () => {
  it("Card uses the card radius and shadow tokens", () => {
    expect(renderToStaticMarkup(createElement(Card, null, "x"))).toContain("rounded-card border border-border bg-surface shadow-card");
  });

  it("Table headings are small and uppercase without a fill; rows are roomy with a hover tint", () => {
    const head = renderToStaticMarkup(createElement("table", null, createElement(THead, null, createElement("tr", null, createElement(TH, null, "User")))));
    expect(head).toContain("uppercase");
    expect(head).not.toContain("bg-surface-alt");
    const row = renderToStaticMarkup(createElement("table", null, createElement("tbody", null, createElement(TR, null, createElement(TD, null, "x")))));
    expect(row).toContain("hover:bg-hover-tint");
    expect(row).toContain("py-3.5");
  });

  it("Badge is a pill and keeps its tones", () => {
    const html = renderToStaticMarkup(jsx(Badge, { tone: "warning", children: "Reassign" }));
    expect(html).toContain("rounded-full");
    expect(html).toContain("bg-warning/10 text-warning");
  });
});
```

- [ ] **Step 3: Run the test to verify it fails**

Run: `pnpm exec vitest run --project unit tests/unit/ui-refresh.test.ts`
Expected: FAIL on `rounded-card`, `bg-surface-alt` and `hover:bg-hover-tint`.

- [ ] **Step 4: Refresh the components**

In `src/components/ui/Card.tsx`, replace

```tsx
    <Tag className={cn("rounded-brand border border-border bg-surface shadow-sm", className)} {...rest}>
```

with

```tsx
    <Tag className={cn("rounded-card border border-border bg-surface shadow-card", className)} {...rest}>
```

Replace the whole of `src/components/ui/Table.tsx` with:

```tsx
import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/cn";

/** Responsive data table. Scrolls horizontally on narrow screens; the caption names it for screen readers. */
export function Table({ caption, children, className, captionVisible = false }: { caption: string; children: ReactNode; className?: string; captionVisible?: boolean }) {
  return (
    <div className={cn("w-full overflow-x-auto", className)}>
      <table className="w-full min-w-[36rem] border-collapse text-left text-sm">
        <caption className={cn(captionVisible ? "pb-2 text-left text-sm font-semibold text-navy" : "sr-only")}>{caption}</caption>
        {children}
      </table>
    </div>
  );
}

export function THead({ children }: { children: ReactNode }) {
  return <thead className="border-b border-border text-xs uppercase tracking-[0.06em] text-muted">{children}</thead>;
}

export function TBody({ children }: { children: ReactNode }) {
  return <tbody className="divide-y divide-border/70">{children}</tbody>;
}

export function TR({ className, ...props }: ComponentProps<"tr">) {
  return <tr className={cn("align-top transition-colors hover:bg-hover-tint/60", className)} {...props} />;
}

export function TH({ className, scope = "col", ...props }: ComponentProps<"th">) {
  return <th scope={scope} className={cn("px-4 py-3.5 font-semibold first:pl-5 last:pr-5", className)} {...props} />;
}

export function TD({ className, ...props }: ComponentProps<"td">) {
  return <td className={cn("px-4 py-3.5 text-ink first:pl-5 last:pr-5", className)} {...props} />;
}
```

In `src/components/ui/Badge.tsx`, replace

```tsx
        "inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-semibold ring-1 ring-inset",
```

with

```tsx
        "inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1 ring-inset",
```

Replace the whole of `src/components/ui/PageHeader.tsx` with:

```tsx
import Link from "next/link";
import type { ReactNode } from "react";

export type Crumb = { href: string; label: string };

/**
 * Page title, optional one-sentence description, actions and an optional breadcrumb for pages
 * deeper than the navigation (the top bar shows the navigation breadcrumb).
 */
export function PageHeader({ title, description, actions, breadcrumbs }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; breadcrumbs?: Crumb[] }) {
  return (
    <header className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0">
        {breadcrumbs && breadcrumbs.length ? (
          <nav aria-label="Page breadcrumb" className="mb-1.5">
            <ol className="flex flex-wrap items-center gap-1 text-sm text-muted">
              {breadcrumbs.map((c, i) => (
                <li key={c.href} className="flex items-center gap-1">
                  {i > 0 ? <span aria-hidden="true">/</span> : null}
                  <Link href={c.href} className="hover:text-primary hover:underline">
                    {c.label}
                  </Link>
                </li>
              ))}
            </ol>
          </nav>
        ) : null}
        <h1 className="text-2xl font-bold tracking-tight sm:text-[1.75rem] sm:leading-tight">{title}</h1>
        {description ? <p className="mt-1 max-w-2xl text-sm text-muted">{description}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `pnpm exec vitest run --project unit tests/unit/ui-refresh.test.ts && pnpm test:unit && pnpm typecheck && pnpm lint`
Expected: all PASS.

- [ ] **Step 6: Commit**

```bash
git add src/components/ui/Card.tsx src/components/ui/Table.tsx src/components/ui/Badge.tsx src/components/ui/PageHeader.tsx tests/unit/ui-refresh.test.ts
git commit -m "Refresh Card, Table, Badge and PageHeader

Same props: cards get the 16 px radius and the cool blue shadow, tables get
small uppercase headings, roomier rows and a hover tint, badges a little more
padding. PageHeader's breadcrumb becomes the Page breadcrumb landmark.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv"
```

### Task K7: Shared e2e helpers and the regression run

**Files:**
- Create: `tests/e2e/internal-helpers.ts`
- Modify: `tests/e2e/internal.spec.ts` (the header only)

**Interfaces:**
- Produces: the helpers listed under "KIT also creates `tests/e2e/internal-helpers.ts`" in the contract.

- [ ] **Step 1: Create the helpers**

Create `tests/e2e/internal-helpers.ts`:

```ts
import type { Locator, Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { expect, test } from "./fixtures";

/**
 * Setup shared by the internal e2e specs (internal.spec.ts and *.internal.spec.ts). The
 * environment variables are described in internal.spec.ts.
 */
export const USER = process.env.E2E_USER_TOKEN;
export const ADMIN = process.env.E2E_ADMIN_TOKEN;
export const SHOTS = process.env.E2E_SHOT_DIR ?? "test-results/shots";
export const DB_URL = process.env.E2E_INTERNAL_DATABASE_URL;
/** The app's APP_BASE_URL, without a trailing slash (public links and Copy my link use it). */
export const APP_BASE = (process.env.E2E_APP_BASE_URL ?? process.env.E2E_BASE_URL ?? "http://localhost:3100").replace(/\/+$/, "");
/** Mara Manager in tests/e2e/internal-seed.sql. */
export const MARA_ID = "55555555-5555-4555-8555-555555555555";
mkdirSync(SHOTS, { recursive: true });

export async function signIn(page: Page, token: string) {
  const base = new URL(test.info().project.use.baseURL ?? "http://localhost:3100");
  await page.context().addCookies([{ name: "btc_session", value: token, domain: base.hostname, path: "/", httpOnly: true, sameSite: "Lax" }]);
}

/** Navigates and waits until the client bundle has loaded and hydrated. */
export async function go(page: Page, url: string) {
  await page.goto(url);
  await page.waitForLoadState("networkidle");
}

/** Clicks a link and waits for the resulting page to load. */
export async function follow(page: Page, link: Locator, url: RegExp) {
  await link.click();
  await page.waitForURL(url);
  await page.waitForLoadState("networkidle");
}

/** Visits a page, fails on server errors or uncaught client errors, and saves a screenshot. */
export async function visit(page: Page, url: string, shot: string) {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const res = await page.goto(url);
  expect(res?.status(), `${url} status`).toBeLessThan(400);
  await expect(page.locator("body")).not.toContainText("Application error");
  await expect(page.locator("body")).not.toContainText("Unhandled Runtime Error");
  await expect(page.locator("main")).toBeVisible();
  await page.waitForLoadState("networkidle");
  await page.screenshot({ path: path.join(SHOTS, `${shot}.png`), fullPage: true });
  expect(errors, `client errors on ${url}`).toEqual([]);
}

/** Adds a one-hour session for `userId` whose raw token is `token`. Needs DB_URL. */
export async function addSession(token: string, userId: string): Promise<void> {
  const db = postgres(DB_URL!, { max: 1, onnotice: () => {} });
  try {
    await db`insert into app.sessions (id, user_id, expires_at)
             values (encode(sha256(${token}::bytea), 'hex'), ${userId}, now() + interval '1 hour')`;
  } finally {
    await db.end();
  }
}

/** Deletes the session added by addSession(). Needs DB_URL. */
export async function removeSession(token: string): Promise<void> {
  const db = postgres(DB_URL!, { max: 1, onnotice: () => {} });
  try {
    await db`delete from app.sessions where id = encode(sha256(${token}::bytea), 'hex')`;
  } finally {
    await db.end();
  }
}
```

- [ ] **Step 2: Use them in internal.spec.ts**

In `tests/e2e/internal.spec.ts`, replace everything from the first line down to (and including) the closing brace of the `visit` function, which is the line just before `test.describe("signed out", () => {`, with:

```ts
import type { Page } from "@playwright/test";
import path from "node:path";
import postgres from "postgres";
import { expect, test } from "./fixtures";
import { ADMIN, DB_URL, SHOTS, USER, follow, go, signIn, visit } from "./internal-helpers";

/**
 * Smoke tests for the internal (employee and admin) UI.
 *
 * Requirements: the app is running and its database contains two sessions whose raw
 * tokens are given in E2E_USER_TOKEN (a regular user who is a team admin of at least one
 * team) and E2E_ADMIN_TOKEN (a global admin). The tests are skipped when either is unset.
 * The interaction tests change data, so run them against a disposable database.
 *
 * E2E_SHOT_DIR (default test-results/shots) receives a full-page screenshot per page.
 * E2E_INTERNAL_DATABASE_URL (optional) is the app's database; the tests that change data
 * directly (ending a Sign in as early) are skipped without it.
 * Every test also fails on browser console errors, such as hydration mismatches (fixtures.ts).
 * Shared helpers are in internal-helpers.ts; more specs are in *.internal.spec.ts.
 */

test.skip(!USER || !ADMIN, "E2E_USER_TOKEN and E2E_ADMIN_TOKEN are required");
```

Then run `grep -n "mkdirSync\|const USER\|const ADMIN\|const SHOTS\|const DB_URL" tests/e2e/internal.spec.ts`; expected: no output.

- [ ] **Step 3: Type- and lint-check**

Run: `pnpm typecheck && pnpm lint`
Expected: clean (`tsconfig.json` includes every `.ts` file, the e2e specs too; remove any import the spec no longer uses).

- [ ] **Step 4: Run the internal e2e suite (regression)**

Follow "Running the internal e2e suite" with `LABEL=kit`, `WT=/home/user/btcbookings/.claude/worktrees/ui-kit`, `PORT=3851`, `DB=btc_ui_kit_e2e`. Run both projects (no `--project` argument).
Expected: the same result as before KIT (all tests pass; the suite has no test that depends on the refreshed classes). Look at three screenshots in `$S/ui-build/kit/shots` (`admin-users.png`, `user-event-types.png`, `admin-overview.png`) with the Read tool: cards have the larger radius and soft shadow, table headings have no grey fill, nothing overlaps.

- [ ] **Step 5: Build**

Run: `pnpm build`
Expected: success.

- [ ] **Step 6: Commit and tear down**

```bash
git add tests/e2e/internal-helpers.ts tests/e2e/internal.spec.ts
git commit -m "Share the internal e2e helpers between spec files

Moves signIn, go, follow and visit into tests/e2e/internal-helpers.ts and
adds session helpers, so later specs (shell, users) can reuse them.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv"
```

Stop the dev server and drop `btc_ui_kit_e2e` (see "Running the internal e2e suite"). Report the branch `ui-kit`, its head commit and the e2e result.

---
## Group SEARCH (parallel): `/api/search` and the quick search dialog

Worktree: `/home/user/btcbookings/.claude/worktrees/ui-search`, branch `ui-search` from `ui-refresh`. Integration database `btc_ui_search_it`. The dialog is not wired into the layout here (SHELL does that), so it has no e2e test in this group; SHELL's e2e tests cover its behaviour.

### Task Q1: Pure search helpers

**Files:**
- Create: `src/lib/search.ts`
- Test: `tests/unit/search.test.ts`

**Interfaces:**
- Consumes: `type Role` from `src/lib/permissions.ts`; `z` from `zod`.
- Produces: everything in `src/lib/search.ts` under "From SEARCH" in the contract.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/search.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { EMPTY_SEARCH, escapeLike, matchNavItems, moveActive, parseSearchQuery, type CommandNavItem } from "@/lib/search";

describe("parseSearchQuery", () => {
  it("trims and accepts 2 to 100 characters", () => {
    expect(parseSearchQuery("an")).toBe("an");
    expect(parseSearchQuery("  ana lopez  ")).toBe("ana lopez");
    expect(parseSearchQuery("x".repeat(100))).toBe("x".repeat(100));
  });

  it("refuses missing, short, blank, long and non-string values", () => {
    for (const v of [null, undefined, "", "a", " a ", "     ", "x".repeat(101), 42, ["an"]]) expect(parseSearchQuery(v)).toBeNull();
  });
});

describe("escapeLike", () => {
  it("makes %, _ and backslash match themselves", () => {
    expect(escapeLike("50%")).toBe("50\\%");
    expect(escapeLike("a_b")).toBe("a\\_b");
    expect(escapeLike("c:\\x")).toBe("c:\\\\x");
    expect(escapeLike("plain text")).toBe("plain text");
  });
});

describe("matchNavItems", () => {
  const items: CommandNavItem[] = [
    { id: "dashboard", label: "Dashboard", href: "/dashboard", trail: [] },
    { id: "admin.users", label: "Users", href: "/admin/users", trail: ["Admin", "People"] },
    { id: "admin.timeOff", label: "Time off", href: "/admin/time-off", trail: ["Admin", "People"] },
    { id: "admin.audit", label: "Audit log", href: "/admin/audit", trail: ["Admin", "System"] },
  ];
  const ids = (q: string) => matchNavItems(items, q).map((i) => i.id);

  it("returns every item, in order, for an empty query", () => {
    expect(ids("")).toEqual(["dashboard", "admin.users", "admin.timeOff", "admin.audit"]);
    expect(ids("   ")).toEqual(["dashboard", "admin.users", "admin.timeOff", "admin.audit"]);
  });

  it("matches labels without regard to case", () => {
    expect(ids("TIME")).toEqual(["admin.timeOff"]);
  });

  it("matches group and section headings", () => {
    expect(ids("people")).toEqual(["admin.users", "admin.timeOff"]);
  });

  it("needs every word", () => {
    expect(ids("admin audit")).toEqual(["admin.audit"]);
    expect(ids("people audit")).toEqual([]);
  });
});

describe("moveActive", () => {
  it("moves and wraps", () => {
    expect(moveActive(0, 1, 3)).toBe(1);
    expect(moveActive(2, 1, 3)).toBe(0);
    expect(moveActive(0, -1, 3)).toBe(2);
  });

  it("starts at an end when nothing is active, and is -1 without options", () => {
    expect(moveActive(-1, 1, 3)).toBe(0);
    expect(moveActive(-1, -1, 3)).toBe(2);
    expect(moveActive(0, 1, 0)).toBe(-1);
  });
});

describe("EMPTY_SEARCH", () => {
  it("has no people and no pages", () => {
    expect(EMPTY_SEARCH).toEqual({ people: [], pages: [] });
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm exec vitest run --project unit tests/unit/search.test.ts`
Expected: FAIL (cannot resolve `@/lib/search`).

- [ ] **Step 3: Write the implementation**

Create `src/lib/search.ts`:

```ts
import { z } from "zod";
import type { Role } from "@/lib/permissions";

/**
 * Quick search (Ctrl+K): shared by GET /api/search (src/app/api/search/route.ts),
 * src/server/search.ts and the dialog (src/components/app/CommandDialog.tsx). Client-safe.
 */

export const PEOPLE_LIMIT = 5;
export const PAGES_LIMIT = 8;
/** The dialog asks the server this long after the last keystroke. */
export const SEARCH_DEBOUNCE_MS = 200;

const querySchema = z.string().trim().min(2).max(100);

/** The trimmed search text, or null when it is missing, not a string, or not 2 to 100 characters. */
export function parseSearchQuery(raw: unknown): string | null {
  const parsed = querySchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** `text` for a LIKE pattern in which %, _ and \ match themselves (as on Admin > Users). */
export function escapeLike(text: string): string {
  return text.replace(/[%_\\]/g, (c) => `\\${c}`);
}

/** A person (admins only): what the dialog shows and what opening needs. */
export type SearchPerson = { id: string; name: string; email: string; role: Role; active: boolean };

/** A booking page: opened at /event-types/<id>; publicPath is copied with the app's base URL. */
export type SearchPage = { id: string; name: string; publicPath: string; teamName: string | null };

export type SearchResponse = { people: SearchPerson[]; pages: SearchPage[] };

export const EMPTY_SEARCH: SearchResponse = { people: [], pages: [] };

/** A navigation link quick search can open. navLinks() in src/lib/nav.ts returns these. */
export type CommandNavItem = { id: string; label: string; href: string; trail: string[] };

/** The links whose label or headings contain every word of `query`; all of them for an empty query. */
export function matchNavItems<T extends CommandNavItem>(items: readonly T[], query: string): T[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...items];
  return items.filter((item) => {
    const text = [...item.trail, item.label].join(" ").toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

/** The option index after moving by `delta`, wrapping; -1 when there are no options. */
export function moveActive(current: number, delta: number, count: number): number {
  if (count <= 0) return -1;
  if (current < 0) return delta > 0 ? 0 : count - 1;
  return (((current + delta) % count) + count) % count;
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm exec vitest run --project unit tests/unit/search.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/search.ts tests/unit/search.test.ts
git commit -m "Add the quick search helpers

Query validation (trimmed, 2 to 100 characters), LIKE escaping, navigation
matching and the response types shared by the route and the dialog.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv"
```

### Task Q2: `GET /api/search` and `src/server/search.ts`

**Files:**
- Create: `src/server/search.ts`, `src/app/api/search/route.ts`
- Test: `tests/integration/search-route.test.ts`

**Interfaces:**
- Consumes: `getSessionUser` (`src/server/auth/session.ts`), `withSessionUser`, `type Tx` (`src/server/db/client.ts`), `can` (`src/lib/permissions.ts`), Task Q1.
- Produces: `searchFor`, `bookingPagesVisibleTo`, `SearchViewer`, the route (see the contract).

Visibility rule for booking pages (spec: "the same visibility rule as the Booking pages list for that role"; for agents: pages they own, pages they host, pages of teams they are an active member of). This plan implements, in one place (`bookingPagesVisibleTo`):
- admins (`pages.manage_all`): their own pages and every team page (what today's Booking pages list shows them, since `app.is_team_admin()` is true for admins);
- everyone else: pages they own, team pages they host (`app.event_type_hosts` → `app.team_members.user_id`), pages of teams where they have an `active` membership, and pages of teams they are a team admin of (today's list shows those).
- Spanish variants (`parent_event_type_id` set) are not results; the list shows them as badges of their parent.

The launch-permissions branch changes the Booking pages list. Task I5 compares the two after that merge and makes them equal. Do not edit `src/app/(app)/event-types/**` here.

- [ ] **Step 1: Write the failing integration test**

Create `tests/integration/search-route.test.ts`:

```ts
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";
import type { SearchResponse } from "@/lib/search";

/**
 * GET /api/search: quick search for the signed-in user. The real session, impersonation and RLS
 * code runs against the test database; only the request's cookies and headers are stood in.
 */

const jar = vi.hoisted(() => ({ values: new Map<string, string>() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "user-agent": "vitest-browser", "x-forwarded-for": "203.0.113.9" }),
  cookies: async () => ({
    get: (name: string) => (jar.values.has(name) ? { name, value: jar.values.get(name)! } : undefined),
    set: (name: string, value: string) => {
      jar.values.set(name, value);
    },
    delete: (arg: string | { name: string }) => {
      jar.values.delete(typeof arg === "string" ? arg : arg.name);
    },
  }),
}));

const { GET, dynamic } = await import("@/app/api/search/route");
const { startImpersonation } = await import("@/server/auth/impersonation");
const { getSessionUser } = await import("@/server/auth/session");

/** Development cookie name (tests do not run with NODE_ENV=production). */
const SESSION = "btc_session";

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  jar.values.clear();
});

async function signIn(userId: string): Promise<void> {
  const token = `session-${userId}-${Math.random().toString(36).slice(2)}`;
  await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, now() + interval '1 day')`;
  jar.values.set(SESSION, token);
}

/** Calls the route; `q` null leaves the parameter out. */
async function search(q: string | null) {
  const url = q === null ? "http://localhost/api/search" : `http://localhost/api/search?q=${encodeURIComponent(q)}`;
  const res = await GET(new Request(url));
  return { status: res.status, cacheControl: res.headers.get("cache-control"), body: (await res.json()) as SearchResponse };
}

const names = (r: { body: SearchResponse }) => r.body.pages.map((p) => p.name).sort();

async function slugOf(userId: string): Promise<string> {
  const [u] = await sql<{ slug: string }[]>`select slug from app.users where id = ${userId}`;
  return u.slug;
}

async function team(name: string): Promise<{ id: string; slug: string }> {
  const slug = `${name.toLowerCase()}-${randomUUID().slice(0, 8)}`;
  const [row] = await sql<{ id: string }[]>`insert into app.teams (name, slug) values (${name}, ${slug}) returning id`;
  return { id: row.id, slug };
}

async function member(teamId: string, user: { id: string; email: string }, status: "active" | "paused" | "pending_onboarding", sfUserId: string | null = null): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    insert into app.team_members (team_id, user_id, email, status, source, weight, sf_user_id)
    values (${teamId}, ${user.id}, ${user.email}, ${status}, 'manual', 7, ${sfUserId}) returning id
  `;
  return row.id;
}

async function page(p: { name: string; slug: string; owner?: string; team?: string; parent?: string; language?: string }): Promise<string> {
  const id = randomUUID();
  await sql`
    insert into app.event_types (id, owner_user_id, team_id, slug, language, parent_event_type_id, name, scheduling_mode, durations, default_duration)
    values (${id}, ${p.owner ?? null}, ${p.team ?? null}, ${p.slug}, ${p.language ?? "en"}, ${p.parent ?? null}, ${p.name},
            ${p.team ? "round_robin" : "individual"}, '{30}', 30)
  `;
  return id;
}

/**
 * Quinn (agent) owns "Planning call" (with a Spanish variant), is an active member of Alpha, a
 * paused member of Bravo who hosts one Bravo page, and a team admin of Charlie. Delta has nothing
 * to do with Quinn; Mona (manager) is an active member of Delta. Olive (agent) owns a page.
 */
async function world() {
  const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
  const manager = await makeUser(sql, { role: "manager", name: "Mona Manager" });
  const agent = await makeUser(sql, { name: "Quinn Agent" });
  const olive = await makeUser(sql, { name: "Olive Other", email: `olive.other-${randomUUID().slice(0, 6)}@bigthinkcapital.com` });
  const [alpha, bravo, charlie, delta] = [await team("Alpha"), await team("Bravo"), await team("Charlie"), await team("Delta")];
  await member(alpha.id, agent, "active", "005000000000001AAA");
  const bravoMember = await member(bravo.id, agent, "paused");
  await sql`insert into app.team_admins (team_id, user_id) values (${charlie.id}, ${agent.id})`;
  await member(delta.id, manager, "active");

  const own = await page({ name: "Planning call", slug: "planning-call", owner: agent.id });
  await page({ name: "Llamada de planificación", slug: "planning-call", owner: agent.id, parent: own, language: "es" });
  const alphaPage = await page({ name: "Planning Alpha", slug: "planning-alpha", team: alpha.id });
  const hosted = await page({ name: "Planning Bravo hosted", slug: "planning-bravo-hosted", team: bravo.id });
  await sql`insert into app.event_type_hosts (event_type_id, team_member_id) values (${hosted}, ${bravoMember})`;
  await page({ name: "Planning Bravo other", slug: "planning-bravo-other", team: bravo.id });
  await page({ name: "Planning Charlie", slug: "planning-charlie", team: charlie.id });
  await page({ name: "Planning Delta", slug: "planning-delta", team: delta.id });
  await page({ name: "Planning Olive", slug: "planning-olive", owner: olive.id });
  await sql`insert into app.event_type_sf_settings (event_type_id, create_sf_lead, static_values)
            values (${alphaPage}, true, '{"csbs__ISO__c": "0015e00000AbCdEAAV"}')`;
  return { admin, manager, agent, olive, alpha, own };
}

describe("GET /api/search", () => {
  it("is rendered per request", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  it("refuses requests without a session, uncached", async () => {
    const res = await GET(new Request("http://localhost/api/search?q=planning"));
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("returns an empty result for a missing, short, blank or long q", async () => {
    const { agent } = await world();
    await signIn(agent.id);
    for (const q of [null, "", "p", " p ", "     ", "x".repeat(101)]) {
      expect(await search(q), String(q)).toEqual({ status: 200, cacheControl: "no-store", body: { people: [], pages: [] } });
    }
    // The text is trimmed before it is used.
    expect(names(await search("  planning call  "))).toEqual(["Planning call"]);
  });

  it("gives an agent the pages they own, host, and of teams they are an active member or admin of", async () => {
    const { agent, alpha } = await world();
    await signIn(agent.id);
    const res = await search("planning");
    expect(res.status).toBe(200);
    expect(res.cacheControl).toBe("no-store");
    expect(res.body.people).toEqual([]);
    // Not: Bravo's other page (paused there, not a host), Delta (not on it), Olive's page, the Spanish variant.
    expect(names(res)).toEqual(["Planning Alpha", "Planning Bravo hosted", "Planning Charlie", "Planning call"].sort());
    const byName = new Map(res.body.pages.map((p) => [p.name, p]));
    expect(byName.get("Planning call")).toMatchObject({ publicPath: `/${await slugOf(agent.id)}/planning-call`, teamName: null });
    expect(byName.get("Planning Alpha")).toMatchObject({ publicPath: `/t/${alpha.slug}/planning-alpha`, teamName: "Alpha" });
  });

  it("matches the slug as well as the name", async () => {
    const { agent } = await world();
    await signIn(agent.id);
    expect(names(await search("planning-alpha"))).toEqual(["Planning Alpha"]);
  });

  it("gives a manager the pages of teams they are an active member of, and no people", async () => {
    const { manager } = await world();
    await signIn(manager.id);
    const res = await search("planning");
    expect(names(res)).toEqual(["Planning Delta"]);
    expect((await search("quinn")).body.people).toEqual([]);
  });

  it("gives an admin their own pages and every team page", async () => {
    const { admin } = await world();
    await signIn(admin.id);
    expect(names(await search("planning"))).toEqual(
      ["Planning Alpha", "Planning Bravo hosted", "Planning Bravo other", "Planning Charlie", "Planning Delta"].sort(),
    );
  });

  it("gives admins up to 5 people by name or email, with role and active state only", async () => {
    const { admin, olive } = await world();
    for (const n of ["A", "B", "C", "D", "E", "F"]) await makeUser(sql, { name: `Planner ${n}` });
    const z = await makeUser(sql, { name: "Planner Z", role: "manager" });
    await sql`update app.users set is_active = false where id = ${z.id}`;
    await signIn(admin.id);

    const res = await search("planner");
    expect(res.body.people.map((p) => p.name)).toEqual(["Planner A", "Planner B", "Planner C", "Planner D", "Planner E"]);
    for (const p of res.body.people) expect(Object.keys(p).sort()).toEqual(["active", "email", "id", "name", "role"]);

    expect((await search("planner z")).body.people).toEqual([{ id: z.id, name: "Planner Z", email: z.email, role: "manager", active: false }]);
    expect((await search(olive.email.slice(0, 11))).body.people.map((p) => p.id)).toEqual([olive.id]);
  });

  it("returns only what the dialog shows: no Salesforce ids, weights or flags", async () => {
    const { admin } = await world();
    await signIn(admin.id);
    const res = await search("planning");
    for (const p of res.body.pages) expect(Object.keys(p).sort()).toEqual(["id", "name", "publicPath", "teamName"]);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain("0015e00000AbCdEAAV");
    expect(text).not.toContain("005000000000001AAA");
    expect(text).not.toMatch(/weight|is_active|is_listed|sf_|csbs/i);
  });

  it("returns the person's results while an admin is signed in as them", async () => {
    const { admin, agent } = await world();
    await signIn(agent.id);
    const own = await search("planning");
    jar.values.clear();

    await signIn(admin.id);
    const started = await startImpersonation((await getSessionUser())!, agent.id);
    if (!started.ok) throw new Error(started.reason);
    const res = await search("planning");
    expect(res.body).toEqual(own.body);
    expect((await search("quinn")).body.people).toEqual([]);
  });

  it("escapes LIKE wildcards", async () => {
    const { admin, agent } = await world();
    await page({ name: "50% off call", slug: "fifty-off", owner: agent.id });
    await page({ name: "500 call", slug: "five-hundred", owner: agent.id });
    await page({ name: "a_b review", slug: "a-b-review", owner: agent.id });
    await page({ name: "axb review", slug: "axb-review", owner: agent.id });
    await signIn(agent.id);
    expect(names(await search("50%"))).toEqual(["50% off call"]);
    expect(names(await search("a_b"))).toEqual(["a_b review"]);
    expect(names(await search("%%"))).toEqual([]);
    expect(names(await search("\\\\"))).toEqual([]);
    jar.values.clear();
    await signIn(admin.id);
    expect((await search("%%")).body.people).toEqual([]);
    expect((await search("__")).body.people).toEqual([]);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_ui_search_it npx vitest run --project integration tests/integration/search-route.test.ts`
Expected: FAIL (cannot resolve `@/app/api/search/route`).

- [ ] **Step 3: Write the server module**

Create `src/server/search.ts`:

```ts
import "server-only";
import type { Tx } from "@/server/db/client";
import { can, type Role } from "@/lib/permissions";
import { escapeLike, PAGES_LIMIT, PEOPLE_LIMIT, type SearchPage, type SearchPerson, type SearchResponse } from "@/lib/search";

export type SearchViewer = { id: string; role: Role };

/**
 * SQL condition: the booking page `et` (alias of app.event_types) is on the viewer's Booking
 * pages list. Admins: their own pages and every team page. Everyone else: pages they own, team
 * pages they host, and pages of teams where they have an active membership or are a team admin.
 * It must match the list in src/app/(app)/event-types/page.tsx (plan Task I5 checks this after
 * the launch-permissions merge). Run it in the viewer's RLS transaction.
 */
export function bookingPagesVisibleTo(tx: Tx, viewer: SearchViewer) {
  if (can(viewer.role, "pages.manage_all")) {
    return tx`(et.owner_user_id = ${viewer.id} or et.team_id is not null)`;
  }
  return tx`(
    et.owner_user_id = ${viewer.id}
    or exists (
      select 1 from app.event_type_hosts h
      join app.team_members m on m.id = h.team_member_id
      where h.event_type_id = et.id and m.user_id = ${viewer.id}
    )
    or exists (select 1 from app.team_members m where m.team_id = et.team_id and m.user_id = ${viewer.id} and m.status = 'active')
    or exists (select 1 from app.team_admins a where a.team_id = et.team_id and a.user_id = ${viewer.id})
  )`;
}

/**
 * Quick search results for the viewer, in the viewer's RLS transaction (withSessionUser). People
 * only with users.manage. Returns only what the dialog shows: no Salesforce ids, weights or
 * internal flags.
 */
export async function searchFor(tx: Tx, viewer: SearchViewer, query: string): Promise<SearchResponse> {
  const like = `%${escapeLike(query)}%`;
  const people = can(viewer.role, "users.manage")
    ? await tx<SearchPerson[]>`
        select u.id, u.name, u.email::text as email, u.role, u.is_active as active
        from app.users u
        where u.name ilike ${like} or u.email ilike ${like}
        order by u.is_active desc, u.name, u.id
        limit ${PEOPLE_LIMIT}
      `
    : [];
  const rows = await tx<{ id: string; name: string; slug: string; team_name: string | null; team_slug: string | null; owner_slug: string | null }[]>`
    select et.id, et.name, et.slug, t.name as team_name, t.slug as team_slug, u.slug as owner_slug
    from app.event_types et
    left join app.teams t on t.id = et.team_id
    left join app.users u on u.id = et.owner_user_id
    where et.parent_event_type_id is null
      and (et.name ilike ${like} or et.slug ilike ${like})
      and ${bookingPagesVisibleTo(tx, viewer)}
    order by et.name, t.name nulls first, et.id
    limit ${PAGES_LIMIT}
  `;
  const pages: SearchPage[] = rows.map((r) => ({
    id: r.id,
    name: r.name,
    publicPath: r.team_slug ? `/t/${r.team_slug}/${r.slug}` : `/${r.owner_slug}/${r.slug}`,
    teamName: r.team_name,
  }));
  return {
    people: people.map((p) => ({ id: p.id, name: p.name, email: p.email, role: p.role, active: p.active })),
    pages,
  };
}
```

- [ ] **Step 4: Write the route**

Create `src/app/api/search/route.ts`:

```ts
import { NextResponse } from "next/server";
import { getSessionUser } from "@/server/auth/session";
import { withSessionUser } from "@/server/db/client";
import { searchFor } from "@/server/search";
import { EMPTY_SEARCH, parseSearchQuery } from "@/lib/search";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * Quick search (Ctrl+K) for the signed-in user: GET /api/search?q=<2 to 100 characters>.
 * Without a session: 401. With a missing or invalid q: an empty result. Runs in the user's RLS
 * transaction, so while an admin is signed in as someone it returns that person's results.
 * People only for users.manage; booking pages only from the user's Booking pages list
 * (src/server/search.ts). Never cached.
 */
export async function GET(request: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });
  const q = parseSearchQuery(new URL(request.url).searchParams.get("q"));
  if (!q) return NextResponse.json(EMPTY_SEARCH, { headers: NO_STORE });
  const results = await withSessionUser(user, (tx) => searchFor(tx, user, q));
  return NextResponse.json(results, { headers: NO_STORE });
}
```

- [ ] **Step 5: Run the test to verify it passes**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_ui_search_it npx vitest run --project integration tests/integration/search-route.test.ts`
Expected: PASS (11 tests). If "gives admins up to 5 people" fails on order, check that `order by u.is_active desc, u.name, u.id` is in place; the expected order assumes the database collation sorts "Planner A" before "Planner B".

- [ ] **Step 6: Commit**

```bash
git add src/server/search.ts src/app/api/search/route.ts tests/integration/search-route.test.ts
git commit -m "Add GET /api/search for quick search

Signed-in users only, in their RLS transaction, so Sign in as returns the
person's results. People only for admins (users.manage); booking pages only
from the user's Booking pages list. q is validated with Zod, LIKE wildcards
are escaped, and responses are never cached.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv"
```

### Task Q3: `CommandDialog`

**Files:**
- Create: `src/components/app/CommandDialog.tsx`

**Interfaces:**
- Consumes: Task Q1 (`matchNavItems`, `moveActive`, `EMPTY_SEARCH`, `SEARCH_DEBOUNCE_MS`, types), `ROLE_LABEL`, `useRouter` from `next/navigation`.
- Produces: `CommandDialog`, `CommandDialogProps` (see the contract). SHELL renders `<CommandDialog open={searchOpen} onClose={...} items={navLinks(nav)} appBaseUrl={appBaseUrl} />`.

Behaviour (spec section 2): a modal `<dialog>` named "Quick search", opened with `showModal()` so the page behind is inert. The input is a combobox with `aria-activedescendant`; Up and Down move through the options (wrapping), Enter opens the active option, Shift+Enter on a booking page copies its public URL (`appBaseUrl + publicPath`) and keeps the dialog open, Esc closes it. Focus returns to the element that had focus when it opened. Groups in order: Go to (always computed on the client from `items`), People, Booking pages (from `/api/search` once the trimmed text has 2 or more characters, 200 ms after the last keystroke; a newer query aborts the older request and only results for the current text are shown). Tab stays on the input (it is the only focusable element). Clicking an option opens it; clicking its "Copy link" label copies.

- [ ] **Step 1: Write the component**

Create `src/components/app/CommandDialog.tsx`:

```tsx
"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { ROLE_LABEL } from "@/lib/permissions";
import { EMPTY_SEARCH, matchNavItems, moveActive, SEARCH_DEBOUNCE_MS, type CommandNavItem, type SearchResponse } from "@/lib/search";
import { cn } from "@/lib/cn";

type Option =
  | { kind: "nav"; key: string; label: string; detail: string | null; href: string }
  | { kind: "person"; key: string; label: string; detail: string; href: string }
  | { kind: "page"; key: string; label: string; detail: string; href: string; url: string };

type Group = { id: string; heading: string; options: Option[] };

export type CommandDialogProps = {
  open: boolean;
  onClose: () => void;
  /** The navigation links the user can see (navLinks() from src/lib/nav.ts). */
  items: CommandNavItem[];
  /** APP_BASE_URL: Copy link copies `${appBaseUrl}${publicPath}`. */
  appBaseUrl: string;
};

/** Quick search (Ctrl+K). Mounted only while open, so every opening starts empty. */
export function CommandDialog(props: CommandDialogProps) {
  if (!props.open) return null;
  return <QuickSearch {...props} />;
}

function QuickSearch({ onClose, items, appBaseUrl }: CommandDialogProps) {
  const id = useId();
  const router = useRouter();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<{ term: string; data: SearchResponse } | null>(null);
  const [active, setActive] = useState(0);
  const [announcement, setAnnouncement] = useState("");

  // Open as a modal: remember what had focus, then focus the input.
  useEffect(() => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    inputRef.current?.focus();
  }, []);

  const term = query.trim();
  const remote = term.length >= 2;

  // People and booking pages: 200 ms after the last keystroke; a newer term aborts this one.
  useEffect(() => {
    if (!remote) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(term)}`, {
          signal: controller.signal,
          cache: "no-store",
          headers: { accept: "application/json" },
        });
        const data = res.ok ? ((await res.json()) as SearchResponse) : EMPTY_SEARCH;
        if (!controller.signal.aborted) setResults({ term, data });
      } catch {
        // Aborted by a newer term, or offline: keep what is shown.
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [term, remote]);

  // Only results for the current text are shown; stale responses are ignored.
  const data = remote && results?.term === term ? results.data : EMPTY_SEARCH;
  const loading = remote && results?.term !== term;
  const groups: Group[] = [
    {
      id: "nav",
      heading: "Go to",
      options: matchNavItems(items, query).map((n) => ({ kind: "nav" as const, key: `nav-${n.id}`, label: n.label, detail: n.trail.length ? n.trail.join(" / ") : null, href: n.href })),
    },
    {
      id: "people",
      heading: "People",
      options: data.people.map((p) => ({
        kind: "person" as const,
        key: `person-${p.id}`,
        label: p.name,
        detail: `${ROLE_LABEL[p.role]} · ${p.active ? "Active" : "Inactive"} · ${p.email}`,
        href: `/admin/users?q=${encodeURIComponent(p.email)}`,
      })),
    },
    {
      id: "pages",
      heading: "Booking pages",
      options: data.pages.map((pg) => ({
        kind: "page" as const,
        key: `page-${pg.id}`,
        label: pg.name,
        detail: `${pg.teamName ? `Team: ${pg.teamName}` : "Personal"} · ${pg.publicPath}`,
        href: `/event-types/${pg.id}`,
        url: `${appBaseUrl}${pg.publicPath}`,
      })),
    },
  ].filter((g) => g.options.length > 0);
  const options = groups.flatMap((g) => g.options);
  const activeIndex = options.length ? Math.min(active, options.length - 1) : -1;
  const activeOption = activeIndex >= 0 ? options[activeIndex] : null;

  function close() {
    dialogRef.current?.close();
  }

  function openOption(option: Option) {
    close();
    router.push(option.href);
  }

  async function copy(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setAnnouncement("Link copied to clipboard");
    } catch {
      setAnnouncement("Could not copy the link");
    }
  }

  function onInputKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setActive(moveActive(activeIndex, e.key === "ArrowDown" ? 1 : -1, options.length));
    } else if (e.key === "Enter" && activeOption) {
      e.preventDefault();
      if (e.shiftKey && activeOption.kind === "page") void copy(activeOption.url);
      else openOption(activeOption);
    } else if (e.key === "Tab") {
      // The input is the only focusable element; keep focus in the dialog.
      e.preventDefault();
    }
  }

  const status = announcement || (loading ? "Searching…" : remote ? `${options.length} result${options.length === 1 ? "" : "s"}` : "");

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={`${id}-title`}
      onClose={() => {
        onClose();
        opener.current?.focus();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) close();
      }}
      className="m-auto mt-[12vh] w-[min(40rem,calc(100vw-2rem))] overflow-hidden rounded-2xl border border-border bg-surface p-0 text-ink shadow-overlay backdrop:bg-navy/40"
    >
      <div className="flex max-h-[76vh] flex-col">
        <h2 id={`${id}-title`} className="sr-only">
          Quick search
        </h2>
        <div className="border-b border-border p-4">
          <label htmlFor={`${id}-input`} className="mb-1.5 block text-sm font-semibold text-navy">
            Search pages, people and booking pages
          </label>
          <input
            ref={inputRef}
            id={`${id}-input`}
            type="text"
            role="combobox"
            autoComplete="off"
            spellCheck={false}
            aria-expanded={options.length > 0}
            aria-controls={`${id}-listbox`}
            aria-autocomplete="list"
            aria-activedescendant={activeIndex >= 0 ? `${id}-option-${activeIndex}` : undefined}
            aria-describedby={`${id}-keys`}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
              setAnnouncement("");
            }}
            onKeyDown={onInputKeyDown}
            placeholder="A page, a person or a booking page"
            className="h-11 w-full rounded-lg border border-border bg-surface px-3 text-base text-ink placeholder:text-muted"
          />
        </div>
        <div id={`${id}-listbox`} role="listbox" aria-label="Results" className="min-h-0 flex-1 overflow-y-auto p-2">
          {groups.map((group) => (
            <div key={group.id} role="group" aria-labelledby={`${id}-${group.id}`}>
              <div id={`${id}-${group.id}`} role="presentation" className="px-3 pb-1 pt-3 text-xs font-bold uppercase tracking-[0.12em] text-muted">
                {group.heading}
              </div>
              {group.options.map((option) => {
                const index = options.indexOf(option);
                const selected = index === activeIndex;
                return (
                  <div
                    key={option.key}
                    id={`${id}-option-${index}`}
                    role="option"
                    aria-selected={selected}
                    aria-describedby={option.kind === "page" ? `${id}-copy-key` : undefined}
                    onClick={() => openOption(option)}
                    onMouseEnter={() => setActive(index)}
                    className={cn("flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-3 py-2", selected ? "bg-primary-tint" : "hover:bg-hover-tint")}
                  >
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className={cn("truncate text-sm font-semibold", selected ? "text-primary" : "text-navy")}>{option.label}</span>
                      {option.detail ? <span className="truncate text-xs text-muted">{option.detail}</span> : null}
                    </span>
                    {option.kind === "page" ? (
                      // Mouse shortcut; keyboard users press Shift+Enter (described on the option).
                      <span
                        aria-hidden="true"
                        onClick={(e) => {
                          e.stopPropagation();
                          void copy(option.url);
                        }}
                        className="shrink-0 rounded-md px-2 py-1 text-xs font-semibold text-primary hover:bg-surface"
                      >
                        Copy link
                      </span>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ))}
          {options.length === 0 ? <p className="px-3 py-6 text-center text-sm text-muted">{loading ? "Searching…" : "No results"}</p> : null}
        </div>
        <div id={`${id}-keys`} className="flex flex-wrap gap-x-4 gap-y-1 border-t border-border bg-surface-alt px-4 py-3 text-xs text-ink">
          <span>Up and Down to move</span>
          <span>Enter to open</span>
          <span id={`${id}-copy-key`}>Shift+Enter copies a booking page link</span>
          <span>Esc to close</span>
        </div>
        <p className="sr-only" aria-live="polite">
          {status}
        </p>
      </div>
    </dialog>
  );
}
```

- [ ] **Step 2: Type-check, lint and build**

Run: `pnpm typecheck && pnpm lint && pnpm build`
Expected: all succeed. If `react-hooks/refs` or `set-state-in-effect` reports a problem, restructure without disabling the rule (the effects above only set state from a timer callback, never synchronously).

- [ ] **Step 3: Commit**

```bash
git add src/components/app/CommandDialog.tsx
git commit -m "Add the quick search dialog

A modal combobox with grouped results: Go to (navigation items the user can
see), People and Booking pages from /api/search, debounced 200 ms with stale
responses ignored. Up and Down move, Enter opens, Shift+Enter copies a booking
page link, Esc closes and returns focus. Not wired into the layout yet.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv"
```

### Task Q4: SEARCH verification

- [ ] **Step 1: Run the checks**

```bash
pnpm test:unit && pnpm typecheck && pnpm lint
env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_ui_search_it pnpm test:integration
```

Expected: all pass (the whole integration suite, to confirm nothing else changed).

- [ ] **Step 2: Clean up and report**

Drop `btc_ui_search_it`. Report the branch `ui-search`, its head commit, and the test counts.

---
## Group SHELL (after NAV, KIT and SEARCH): sidebar, top bar, drawer, account menu, quick search wiring

Starts only when `ui-nav`, `ui-kit` and `ui-search` are finished. Internal e2e database `btc_ui_shell_e2e`, port 3852.

### Task SH0: Merge the three parallel branches into `ui-refresh`

**Files:** none changed by hand.

- [ ] **Step 1: Merge**

```bash
cd /home/user/btcbookings/.claude/worktrees/ui-refresh
git status --short            # expected: empty
S=/tmp/claude-0/-home-user-btcbookings/a62f2f8c-6908-5f5e-86c3-cfb9139fa6af/scratchpad
for b in ui-nav ui-kit ui-search; do
  printf 'Merge %s into ui-refresh\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\nClaude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv\n' "$b" > $S/ui-build/merge-msg.txt
  git merge --no-ff "$b" -F $S/ui-build/merge-msg.txt || break
done
git log --oneline -5
```

Expected: three merge commits and no conflicts (the three branches touch disjoint files; see the file map). If a conflict appears, stop and report it.

- [ ] **Step 2: Verify the merged branch**

```bash
pnpm install --frozen-lockfile --prefer-offline
pnpm test:unit && pnpm typecheck && pnpm lint
```

Expected: all pass.

- [ ] **Step 3: Create the SHELL worktree**

```bash
cd /home/user/btcbookings
git worktree add .claude/worktrees/ui-shell -b ui-shell ui-refresh
cd .claude/worktrees/ui-shell && pnpm install --frozen-lockfile --prefer-offline
```

All later SHELL tasks run in `/home/user/btcbookings/.claude/worktrees/ui-shell`. Build the e2e scripts now ("Running the internal e2e suite", `LABEL=shell`, `PORT=3852`, `DB=btc_ui_shell_e2e`), create the database and start the dev server; it serves every SHELL task.

### Task SH1: Sidebar, account menu and the new layout (desktop)

**Files:**
- Create: `src/components/app/AccountMenu.tsx`, `src/components/app/Sidebar.tsx`, `src/components/app/AppShell.tsx`, `tests/e2e/shell.internal.spec.ts`
- Modify: `src/app/(app)/layout.tsx`, `src/app/(app)/admin/layout.tsx`, `tests/e2e/internal.spec.ts`
- Delete: `src/components/app/AppNav.tsx`, `src/app/(app)/admin/AdminNav.tsx`

**Interfaces:**
- Consumes: `navFor`, `activeItem`, `Nav`, `NavItem` (NAV); `Menu`, `MenuLink`, `MenuPostItem`, `MenuSeparator`, `Avatar`, `Icon` (KIT); test helpers (KIT).
- Produces: `AppShell`, `AppShellProps`, `Sidebar`, `AccountMenu`, `AccountUser`.

- [ ] **Step 1: Write the failing e2e tests**

Create `tests/e2e/shell.internal.spec.ts`:

```ts
import type { Page } from "@playwright/test";
import path from "node:path";
import { expect, test } from "./fixtures";
import { ADMIN, APP_BASE, DB_URL, MARA_ID, SHOTS, USER, addSession, go, removeSession, signIn } from "./internal-helpers";

/**
 * The app shell (docs/superpowers/specs/2026-12-03-ui-refresh-navigation-design.md): the sidebar
 * per role, the current page, the account menu, the top bar and quick search. Tests tagged
 * @mobile run in the mobile project (the menu drawer).
 */
test.skip(!USER || !ADMIN, "E2E_USER_TOKEN and E2E_ADMIN_TOKEN are required");

const mainNav = (page: Page) => page.getByRole("navigation", { name: "Main" });
const linkLabels = async (page: Page) => (await mainNav(page).getByRole("link").allTextContents()).map((t) => t.trim());
const headings = async (page: Page) => (await mainNav(page).locator("p").allTextContents()).map((t) => t.trim());
const accountButton = (page: Page) => page.getByRole("button", { name: /Account menu/ });
const MAIN = ["Dashboard", "Bookings", "Booking pages", "Availability"];

test.describe("sidebar", () => {
  test("an agent sees the main items with My teams and nothing from Admin", async ({ page }) => {
    await signIn(page, USER!);
    await go(page, "/dashboard");
    expect(await linkLabels(page)).toEqual([...MAIN, "My teams"]);
    expect(await headings(page)).toEqual([]);
    await page.screenshot({ path: path.join(SHOTS, "shell-agent-sidebar.png") });
  });

  test("an admin sees the Admin overview and four groups; Integrations is Admin > Integrations", async ({ page }) => {
    await signIn(page, ADMIN!);
    await go(page, "/dashboard");
    expect(await linkLabels(page)).toEqual([
      ...MAIN,
      "Teams",
      "Admin",
      "Users",
      "Time off",
      "Home page routing",
      "Lead routing (ISO)",
      "Import",
      "Integrations",
      "Salesforce jobs",
      "Sync status",
      "Webhooks",
      "Settings",
      "Audit log",
      "Errors",
    ]);
    expect(await headings(page)).toEqual(["People", "Booking flow", "Connections", "System"]);
    await expect(mainNav(page).getByRole("link", { name: "Admin", exact: true })).toHaveAttribute("href", "/admin");
    await expect(mainNav(page).getByRole("link", { name: "Integrations" })).toHaveAttribute("href", "/admin/integrations");
    await page.screenshot({ path: path.join(SHOTS, "shell-admin-sidebar.png") });
  });

  test("a manager sees Time off and Audit log under a plain Admin heading", async ({ page }) => {
    test.skip(!DB_URL, "E2E_INTERNAL_DATABASE_URL is required to add a manager session");
    const token = `shell-manager-${Date.now()}`;
    await addSession(token, MARA_ID);
    try {
      await signIn(page, token);
      await go(page, "/dashboard");
      expect(await linkLabels(page)).toEqual([...MAIN, "Teams", "Time off", "Audit log"]);
      expect(await headings(page)).toEqual(["Admin"]);
      await expect(mainNav(page).getByRole("link", { name: "Admin", exact: true })).toHaveCount(0);
    } finally {
      await removeSession(token);
    }
  });

  test("marks the current page, including pages below an item", async ({ page }) => {
    await signIn(page, ADMIN!);
    const current = mainNav(page).locator('[aria-current="page"]');
    for (const [url, label] of [
      ["/dashboard", "Dashboard"],
      ["/admin", "Admin"],
      ["/admin/users", "Users"],
      ["/admin/salesforce/jobs", "Salesforce jobs"],
      ["/admin/teams/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/sync", "Sync status"],
      ["/bookings/b1000000-0000-4000-8000-000000000001", "Bookings"],
    ] as const) {
      await go(page, url);
      await expect(current, url).toHaveCount(1);
      await expect(current, url).toHaveText(label);
    }
  });
});

test.describe("account menu", () => {
  test("opens from the keyboard with the admin's links and returns focus on Esc", async ({ page }) => {
    await signIn(page, ADMIN!);
    await go(page, "/dashboard");
    const button = accountButton(page);
    await expect(button).toContainText("Mike Perticone");
    await expect(button).toContainText("Admin");
    await button.focus();
    await page.keyboard.press("Enter");
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await expect(menu.locator("xpath=..")).toContainText("mike.perticone@bigthinkcapital.com");
    await expect(menu.getByRole("menuitem")).toHaveText([/View my booking page/, "API keys and apps", "Sign out"]);
    const view = menu.getByRole("menuitem", { name: /View my booking page/ });
    await expect(view).toBeFocused();
    await expect(view).toHaveAttribute("href", `${APP_BASE}/mike-perticone`);
    await expect(view).toHaveAttribute("target", "_blank");
    await page.keyboard.press("ArrowDown");
    await expect(menu.getByRole("menuitem", { name: "API keys and apps" })).toBeFocused();
    await page.keyboard.press("End");
    await expect(menu.getByRole("menuitem", { name: "Sign out" })).toBeFocused();
    await page.keyboard.press("Home");
    await expect(view).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(button).toBeFocused();
  });

  test("an agent's menu has no API keys and apps, and a click outside closes it", async ({ page }) => {
    await signIn(page, USER!);
    await go(page, "/dashboard");
    await accountButton(page).click();
    const menu = page.getByRole("menu");
    await expect(menu.getByRole("menuitem")).toHaveText([/View my booking page/, "Sign out"]);
    await expect(menu.getByRole("menuitem", { name: /View my booking page/ })).toHaveAttribute("href", `${APP_BASE}/ana-lopez`);
    await page.locator("main h1").click();
    await expect(menu).toBeHidden();
  });
});
```

Update the existing tests in `tests/e2e/internal.spec.ts` that depend on the old navigation:

(a) In "Integrations is not offered or reachable, and connecting an app is refused" (regular user), replace

```ts
    await go(page, "/dashboard");
    await expect(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Integrations" })).toHaveCount(0);
    await page.goto("/settings/integrations");
    await expect(page).toHaveURL(/\/dashboard\?error=forbidden/);
    // OAuth consent for an MCP client: a plain refusal, with nothing to approve.
```

with

```ts
    await go(page, "/dashboard");
    await expect(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Integrations" })).toHaveCount(0);
    // API keys and apps (Settings > Integrations) is in the account menu, for admins only.
    await page.getByRole("button", { name: /Account menu/ }).click();
    await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "API keys and apps" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.goto("/settings/integrations");
    await expect(page).toHaveURL(/\/dashboard\?error=forbidden/);
    // OAuth consent for an MCP client: a plain refusal, with nothing to approve.
```

(b) Replace

```ts
  test("integrations: the nav link, and an API key created and revoked", async ({ page }) => {
    await go(page, "/dashboard");
    await follow(page, page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Integrations" }), /\/settings\/integrations$/);
```

with

```ts
  test("integrations: the account menu link, and an API key created and revoked", async ({ page }) => {
    await go(page, "/dashboard");
    // The sidebar's Integrations is Admin > Integrations; the admin's own keys are in the account menu.
    await expect(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Integrations" })).toHaveAttribute("href", "/admin/integrations");
    await page.getByRole("button", { name: /Account menu/ }).click();
    await follow(page, page.getByRole("menuitem", { name: "API keys and apps" }), /\/settings\/integrations$/);
```

(c) In "goes to sign-in when the session was signed out in another tab", replace

```ts
    await other.getByRole("button", { name: /Account menu/ }).first().click();
    await other.getByRole("button", { name: "Sign out" }).click();
```

with

```ts
    await other.getByRole("button", { name: /Account menu/ }).click();
    await other.getByRole("menuitem", { name: "Sign out" }).click();
```

(d) In "signs in as Ana: banner, her dashboard, blocked controls, an audited change, return", replace

```ts
    await expect(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Integrations" })).toHaveCount(0);
    await page.goto("/settings/integrations");
    await expect(page).toHaveURL(/\/dashboard\?error=forbidden/);

    // An allowed change is saved for Ana.
```

with

```ts
    await expect(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Integrations" })).toHaveCount(0);
    await page.getByRole("button", { name: /Account menu/ }).click();
    await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "API keys and apps" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.goto("/settings/integrations");
    await expect(page).toHaveURL(/\/dashboard\?error=forbidden/);

    // An allowed change is saved for Ana.
```

(e) Replace the whole test "signed in as a manager, Integrations is not offered or reachable" with

```ts
  test("signed in as a manager, Integrations is not offered or reachable", async ({ page }) => {
    const openAccountMenu = async () => {
      await page.getByRole("button", { name: /Account menu/ }).click();
      await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
    };
    await go(page, "/dashboard");
    await openAccountMenu();
    await expect(page.getByRole("menuitem", { name: "API keys and apps" })).toBeVisible();
    await page.keyboard.press("Escape");
    await signInAs(page, "Mara Manager");
    await expect(nav(page).getByRole("link", { name: "Audit log" })).toBeVisible();
    await expect(nav(page).getByRole("link", { name: "Integrations" })).toHaveCount(0);
    await openAccountMenu();
    await expect(page.getByRole("menuitem", { name: "API keys and apps" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.goto("/settings/integrations");
    await expect(page).toHaveURL(/\/dashboard\?error=forbidden/);
    await page.getByRole("button", { name: "Return to admin" }).click();
    await page.waitForURL(/\/admin\/users$/);
    await page.waitForLoadState("networkidle");
    await expect(nav(page).getByRole("link", { name: "Integrations" })).toHaveAttribute("href", "/admin/integrations");
    await openAccountMenu();
    await expect(page.getByRole("menuitem", { name: "API keys and apps" })).toBeVisible();
  });
```

(f) In "a refresh keeps keyboard focus on Return to admin and restarts the count from the server", replace

```ts
    for (let i = 0; i < 5 && !(await returnButton.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press("Tab");
```

with

```ts
    // The sidebar (logo, navigation, account menu) comes before the banner in the tab order.
    for (let i = 0; i < 20 && !(await returnButton.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press("Tab");
```

(g) In "Sign out while signed in as someone returns to Admin > Users, still signed in", replace

```ts
    await page.getByRole("button", { name: /Mara Manager/ }).click();
    await page.getByRole("button", { name: "Sign out" }).click();
```

with

```ts
    await page.getByRole("button", { name: /Account menu/ }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
```

(h) In the "manager" describe's "Integrations is not offered or reachable", replace

```ts
    await expect(main.getByRole("link", { name: "Integrations" })).toHaveCount(0);
    await page.goto("/settings/integrations");
```

with

```ts
    await expect(main.getByRole("link", { name: "Integrations" })).toHaveCount(0);
    await page.getByRole("button", { name: /Account menu/ }).click();
    await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "API keys and apps" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.goto("/settings/integrations");
```

Then check nothing else in the suite uses the old navigation: `grep -n '"Main mobile"\|name: "Sign out" })\|first().click()' tests/e2e/internal.spec.ts`. Expected: only the two mobile tests (lines with "Main mobile"), which Task SH2 replaces.

- [ ] **Step 2: Run the new and changed tests to verify they fail**

Recreate the database, make sure the dev server is running, then run `$S/ui-build/shell/e2e.sh --project desktop -g "sidebar|account menu|Integrations|integrations|signed out in another tab|Sign out while"`.
Expected: FAIL (the old top navigation has no "Account menu" menu items, no "My teams", no groups).

- [ ] **Step 3: Write the account menu**

Create `src/components/app/AccountMenu.tsx`:

```tsx
"use client";

import { Avatar } from "@/components/ui/Avatar";
import { Icon } from "@/components/ui/icons";
import { Menu, MenuLink, MenuPostItem, MenuSeparator } from "@/components/ui/Menu";
import { ROLE_LABEL, type Role } from "@/lib/permissions";
import type { NavItem } from "@/lib/nav";

export type AccountUser = { name: string; email: string; role: Role; photoUrl: string | null };

/**
 * The account button at the bottom of the sidebar (avatar, name, role) and its menu: the name and
 * email, View my booking page (new tab), the account links from navFor() ("API keys and apps"
 * for admins) and Sign out (POST /api/auth/logout).
 */
export function AccountMenu({ user, myLink, links }: { user: AccountUser; myLink: string; links: NavItem[] }) {
  return (
    <Menu
      align="start"
      trigger={
        <>
          <Avatar name={user.name} photoUrl={user.photoUrl} size="sm" />
          <span className="flex min-w-0 flex-1 flex-col leading-tight">
            <span className="truncate text-sm font-semibold text-navy">{user.name}</span>
            <span className="text-xs text-muted">{ROLE_LABEL[user.role]}</span>
          </span>
          <Icon name="chevronUpDown" className="size-4 text-muted" />
          <span className="sr-only">Account menu</span>
        </>
      }
      triggerClassName="flex min-h-11 w-full items-center gap-2.5 rounded-xl border border-border bg-surface p-2.5 text-left transition-colors hover:bg-hover-tint"
      panelClassName="w-60"
      header={
        <div className="mb-1 border-b border-border px-3 pb-2 pt-1.5">
          <p className="truncate text-sm font-semibold text-navy">{user.name}</p>
          <p className="truncate text-xs text-muted">{user.email}</p>
        </div>
      }
    >
      <MenuLink href={myLink} newTab>
        <Icon name="externalLink" className="size-4" />
        View my booking page
      </MenuLink>
      {links.map((link) => (
        <MenuLink key={link.id} href={link.href}>
          <Icon name={link.icon} className="size-4" />
          {link.label}
        </MenuLink>
      ))}
      <MenuSeparator />
      <MenuPostItem action="/api/auth/logout" tone="danger">
        <Icon name="signOut" className="size-4" />
        Sign out
      </MenuPostItem>
    </Menu>
  );
}
```

- [ ] **Step 4: Write the sidebar**

Create `src/components/app/Sidebar.tsx`:

```tsx
"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useId } from "react";
import { activeItem, type Nav, type NavItem } from "@/lib/nav";
import { Icon } from "@/components/ui/icons";
import { AccountMenu, type AccountUser } from "@/components/app/AccountMenu";
import { brand } from "@/theme/brand";
import { cn } from "@/lib/cn";

const HEADING = "px-2.5 pb-1 pt-3 text-xs font-semibold uppercase tracking-[0.08em] text-muted";

/**
 * The sidebar: the logo and product name (to /dashboard), one "Main" navigation built from
 * navFor() and the account menu. Rendered as the desktop column and inside the menu drawer. The
 * current page's item has aria-current="page" (activeItem(): the longest path-prefix match).
 */
export function Sidebar({ nav, user, myLink }: { nav: Nav; user: AccountUser; myLink: string }) {
  const pathname = usePathname();
  const current = activeItem(nav, pathname)?.id ?? null;
  const id = useId();
  return (
    <div className="flex h-full flex-col gap-5 px-3.5 py-5">
      <Link href="/dashboard" className="flex flex-col items-start gap-1.5 rounded-lg px-2 py-1">
        <Image src={brand.logo.light.src} alt="" width={brand.logo.light.width} height={brand.logo.light.height} className="h-8 w-auto" priority />
        <span className="text-xs font-semibold tracking-[0.02em] text-navy">{brand.productName}</span>
      </Link>
      <nav aria-label="Main" className="-mx-1 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-1">
        {nav.sections.map((section) => (
          <div key={section.id} className={cn("flex flex-col gap-0.5", section.id !== "main" && "border-t border-border pt-3")}>
            {section.heading ? (
              <p id={`${id}-${section.id}`} className={HEADING}>
                {section.heading}
              </p>
            ) : null}
            {section.link ? (
              <ul className="flex flex-col gap-0.5">
                <li>
                  <SidebarLink item={section.link} current={current === section.link.id} />
                </li>
              </ul>
            ) : null}
            {section.groups.map((group, index) => {
              const headingId = group.label ? `${id}-${section.id}-${index}` : section.heading ? `${id}-${section.id}` : undefined;
              return (
                <div key={group.label ?? index} className="flex flex-col gap-0.5">
                  {group.label ? (
                    <p id={headingId} className={HEADING}>
                      {group.label}
                    </p>
                  ) : null}
                  <ul aria-labelledby={headingId} className="flex flex-col gap-0.5">
                    {group.items.map((item) => (
                      <li key={item.id}>
                        <SidebarLink item={item} current={current === item.id} />
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
        ))}
      </nav>
      <AccountMenu user={user} myLink={myLink} links={nav.account} />
    </div>
  );
}

function SidebarLink({ item, current }: { item: NavItem; current: boolean }) {
  return (
    <Link
      href={item.href}
      aria-current={current ? "page" : undefined}
      className={cn(
        "flex min-h-10 items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors",
        current ? "bg-primary-tint font-semibold text-primary" : "font-medium text-muted hover:bg-hover-tint hover:text-navy",
      )}
    >
      <Icon name={item.icon} className="size-[18px]" />
      {item.label}
    </Link>
  );
}
```

- [ ] **Step 5: Write the shell (desktop version)**

Create `src/components/app/AppShell.tsx` (Task SH2 replaces it with the full version):

```tsx
"use client";

import type { ReactNode } from "react";
import type { Nav } from "@/lib/nav";
import type { AccountUser } from "@/components/app/AccountMenu";
import { Sidebar } from "@/components/app/Sidebar";

export type AppShellProps = {
  nav: Nav;
  user: AccountUser;
  /** `${APP_BASE_URL}/<slug>`: View my booking page and Copy my link. */
  myLink: string;
  /** APP_BASE_URL, for the public links quick search copies. */
  appBaseUrl: string;
  /** The Sign in as banner, above the top bar. */
  banner: ReactNode;
  /** The Outlook reconnect banner, below the top bar. */
  notice: ReactNode;
  children: ReactNode;
};

/** The internal app's frame: the sidebar column at 1024 px and wider, then the page. */
export function AppShell({ nav, user, myLink, banner, notice, children }: AppShellProps) {
  return (
    <div className="flex min-h-screen flex-1">
      <div className="sticky top-0 hidden h-screen w-64 shrink-0 border-r border-border bg-surface lg:block">
        <Sidebar nav={nav} user={user} myLink={myLink} />
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        {banner}
        {notice}
        <main id="main" className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6 sm:py-8 lg:px-8">
          {children}
        </main>
      </div>
    </div>
  );
}
```

- [ ] **Step 6: Use it in the layout; remove AppNav and AdminNav**

Replace the whole of `src/app/(app)/layout.tsx` with:

```tsx
import { Suspense } from "react";
import { requireUser } from "@/server/auth/session";
import { env } from "@/server/env";
import { AppShell } from "@/components/app/AppShell";
import { ImpersonationBanner } from "@/components/app/ImpersonationBanner";
import { ReconnectBanner } from "@/components/app/ReconnectBanner";
import { SignedInAsWatcher } from "@/components/app/SignedInAsWatcher";
import { ToastProvider } from "@/components/ui/Toast";
import { signedInAsState } from "@/lib/impersonation";
import { navFor } from "@/lib/nav";
import { returnToAdminAction } from "./_actions/impersonation";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  const needsReconnect = user.calendarStatus !== "healthy";
  // While an admin is signed in as this user, every page says so and offers the way back. The
  // banner counts down on the client, because this layout does not re-render on navigation. It
  // is keyed by the end time: a refresh (new msLeft) updates it in place and keeps focus on
  // Return to admin; a new Sign in as mounts a new one.
  const now = new Date();
  const msLeft = user.impersonator ? user.impersonator.expiresAt.getTime() - now.getTime() : 0;
  const appBaseUrl = env().APP_BASE_URL;
  return (
    <ToastProvider>
      {user.role === "admin" || user.impersonator ? <SignedInAsWatcher state={signedInAsState(user)} /> : null}
      <AppShell
        // The sidebar shows only what the role can open; every page still checks access itself.
        nav={navFor(user.role)}
        user={{ name: user.name, email: user.email, role: user.role, photoUrl: user.photoUrl }}
        myLink={`${appBaseUrl}/${user.slug}`}
        appBaseUrl={appBaseUrl}
        banner={
          user.impersonator ? (
            <ImpersonationBanner key={user.impersonator.expiresAt.toISOString()} name={user.name} role={user.role} msLeft={msLeft} returnAction={returnToAdminAction} />
          ) : null
        }
        notice={
          needsReconnect ? (
            <Suspense fallback={null}>
              <ReconnectBanner status={user.calendarStatus} blocked={Boolean(user.impersonator)} />
            </Suspense>
          ) : null
        }
      >
        {children}
      </AppShell>
    </ToastProvider>
  );
}
```

Replace the whole of `src/app/(app)/admin/layout.tsx` with:

```tsx
import { requireCapability } from "@/server/auth/session";

/**
 * Every page under /admin requires at least the audit.read capability (admins and managers).
 * Pages in the (admin-only) route group additionally require a global admin in their own
 * layout; the audit log and the time-off list (read-only for managers) are the only pages
 * managers can open. These checks run on the server for each request. The admin pages are in
 * the sidebar (src/lib/nav.ts).
 */
export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  await requireCapability("audit.read");
  return <>{children}</>;
}
```

Delete the old navigation:

```bash
git rm src/components/app/AppNav.tsx "src/app/(app)/admin/AdminNav.tsx"
grep -rn "AppNav\|AdminNav" src tests
```

Expected: no output.

- [ ] **Step 7: Run the tests to verify they pass**

Run: `pnpm typecheck && pnpm lint`, then `$S/ui-build/shell/e2e.sh --project desktop`.
Expected: the whole desktop project passes, including the new "sidebar" and "account menu" tests and the updated tests (a) to (h). The mobile project is not run yet: below 1024 px this step has no navigation; Task SH2 adds it.

- [ ] **Step 8: Commit**

```bash
git add src/components/app/AccountMenu.tsx src/components/app/Sidebar.tsx src/components/app/AppShell.tsx \
  "src/app/(app)/layout.tsx" "src/app/(app)/admin/layout.tsx" tests/e2e/shell.internal.spec.ts tests/e2e/internal.spec.ts
git commit -m "Replace the top navigation and the admin tab bar with a sidebar

The sidebar comes from navFor(role): the main items, then for admins the
Admin overview and the People, Booking flow, Connections and System groups,
for managers Time off and Audit log. The account menu at its bottom holds
View my booking page, API keys and apps (admins) and Sign out. AppNav and
AdminNav are removed; the admin layout keeps its capability check.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv"
```

### Task SH2: Top bar, menu drawer and quick search

**Files:**
- Create: `src/components/app/TopBar.tsx`, `src/components/app/MobileNav.tsx`, `src/components/app/CopyMyLink.tsx`
- Modify: `src/components/app/CopyButton.tsx`, `src/components/app/AppShell.tsx` (full version), `tests/e2e/shell.internal.spec.ts`, `tests/e2e/internal.spec.ts` (the mobile tests)

**Interfaces:**
- Consumes: `breadcrumb`, `navLinks` (NAV); `Icon`, `trapTab` (KIT); `CommandDialog` (SEARCH).
- Produces: `TopBar`, `MobileNav`, `CopyMyLink`, `CopyButton` prop `iconOnlyBelowSm`.

- [ ] **Step 1: Write the failing e2e tests**

In `tests/e2e/shell.internal.spec.ts`, change the helpers import to

```ts
import { ADMIN, APP_BASE, DB_URL, MARA_ID, SHOTS, USER, addSession, follow, go, removeSession, signIn } from "./internal-helpers";
```

and append:

```ts
test.describe("top bar", () => {
  test("the breadcrumb comes from the navigation", async ({ page }) => {
    await signIn(page, ADMIN!);
    await go(page, "/admin/users");
    const crumbs = page.getByRole("navigation", { name: "Breadcrumb" });
    await expect(crumbs).toHaveText(/Admin\s*\/\s*People\s*\/\s*Users/);
    await expect(crumbs.getByRole("link", { name: "Admin" })).toHaveAttribute("href", "/admin");
    await expect(crumbs.locator('[aria-current="page"]')).toHaveText("Users");
    await go(page, "/bookings/b1000000-0000-4000-8000-000000000001");
    await expect(crumbs.getByRole("link", { name: "Bookings" })).toHaveAttribute("href", "/bookings");
  });

  test("Copy my link copies the user's booking page URL", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await signIn(page, USER!);
    await go(page, "/dashboard");
    await page.getByRole("button", { name: "Copy my link" }).click();
    await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${APP_BASE}/ana-lopez`);
  });
});

test.describe("quick search", () => {
  const dialog = (page: Page) => page.getByRole("dialog", { name: "Quick search" });
  const searchButton = (page: Page) => page.getByRole("button", { name: "Search pages, people and booking pages" });

  test("Ctrl+K opens it, Esc closes it and returns focus, Enter opens the selected page", async ({ page }) => {
    await signIn(page, ADMIN!);
    await go(page, "/dashboard");
    await searchButton(page).focus();
    await page.keyboard.press("Control+k");
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page).getByRole("combobox")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await expect(searchButton(page)).toBeFocused();

    await page.keyboard.press("Control+k");
    await expect(dialog(page).getByRole("combobox")).toBeFocused();
    await page.keyboard.type("audit");
    await expect(dialog(page).getByRole("option", { name: /Audit log/ })).toHaveAttribute("aria-selected", "true");
    await page.screenshot({ path: path.join(SHOTS, "shell-quick-search.png") });
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/admin\/audit$/);
    await expect(dialog(page)).toHaveCount(0);
  });

  test("an admin finds a person and opens Admin > Users for them", async ({ page }) => {
    await signIn(page, ADMIN!);
    await go(page, "/dashboard");
    await searchButton(page).click();
    await expect(dialog(page).getByRole("combobox")).toBeFocused();
    await page.keyboard.type("carla");
    const person = dialog(page).getByRole("group", { name: "People" }).getByRole("option", { name: /Carla Diaz/ });
    await expect(person).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/admin\/users\?q=carla\.diaz%40bigthinkcapital\.com$/);
    await expect(page.getByRole("main").getByText("carla.diaz@bigthinkcapital.com")).toBeVisible();
  });

  test("an agent moves with the arrow keys and finds their booking pages, but no people", async ({ page }) => {
    await signIn(page, USER!);
    await go(page, "/dashboard");
    await searchButton(page).click();
    const input = dialog(page).getByRole("combobox");
    await expect(input).toBeFocused();
    await page.keyboard.type("book");
    const options = dialog(page).getByRole("option");
    await expect(options).toHaveText([/Bookings/, /Booking pages/]);
    await expect(options.nth(0)).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("ArrowDown");
    await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
    await expect(input).toHaveAttribute("aria-activedescendant", (await options.nth(1).getAttribute("id"))!);
    await page.keyboard.press("ArrowDown");
    await expect(options.nth(0)).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("ArrowUp");
    await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");

    await input.fill("carla");
    await expect(dialog(page).getByText("No results")).toBeVisible();

    await input.fill("intro");
    const intro = dialog(page).getByRole("group", { name: "Booking pages" }).getByRole("option", { name: /Intro call/ });
    await expect(intro).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/event-types\/e1000000-0000-4000-8000-000000000001$/);
  });

  test("Shift+Enter copies a booking page's public link and keeps the dialog open", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await signIn(page, USER!);
    await go(page, "/dashboard");
    await page.keyboard.press("Control+k");
    await expect(dialog(page).getByRole("combobox")).toBeFocused();
    await page.keyboard.type("intro");
    await expect(dialog(page).getByRole("option", { name: /Intro call/ })).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Shift+Enter");
    await expect(dialog(page).getByText("Link copied to clipboard")).toBeAttached();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${APP_BASE}/ana-lopez/intro-call`);
    await expect(dialog(page)).toBeVisible();
  });
});

test.describe("menu drawer @mobile", () => {
  test("focus moves in and stays in; Esc closes it and returns focus @mobile", async ({ page }) => {
    await signIn(page, USER!);
    await go(page, "/dashboard");
    const toggle = page.getByRole("button", { name: "Open menu" });
    await toggle.click();
    const drawer = page.getByRole("dialog", { name: "Menu" });
    await expect(drawer.getByRole("button", { name: "Close menu" })).toBeFocused();
    for (let i = 0; i < 10; i++) {
      await page.keyboard.press("Tab");
      expect(await page.evaluate(() => Boolean(document.activeElement?.closest("dialog"))), `Tab ${i + 1}`).toBe(true);
    }
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press("Shift+Tab");
      expect(await page.evaluate(() => Boolean(document.activeElement?.closest("dialog"))), `Shift+Tab ${i + 1}`).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    await follow(page, drawer.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Bookings" }), /\/bookings$/);
    await expect(drawer).toHaveCount(0);
  });
});
```

In `tests/e2e/internal.spec.ts`, replace the first two tests of `test.describe("mobile @mobile", ...)` ("navigation disclosure @mobile" and "admin navigation includes Integrations @mobile") with:

```ts
  test("navigation drawer @mobile", async ({ page }) => {
    await signIn(page, USER!);
    await go(page, "/dashboard");
    const toggle = page.getByRole("button", { name: "Open menu" });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    const drawer = page.getByRole("dialog", { name: "Menu" });
    await expect(drawer.getByRole("button", { name: "Close menu" })).toBeFocused();
    await page.screenshot({ path: path.join(SHOTS, "mobile-nav-open.png"), fullPage: false });
    const main = drawer.getByRole("navigation", { name: "Main" });
    await expect(main.getByRole("link", { name: "Integrations" })).toHaveCount(0);
    await follow(page, main.getByRole("link", { name: "Availability" }), /\/availability/);
    await expect(drawer).toHaveCount(0);
    await page.screenshot({ path: path.join(SHOTS, "mobile-availability.png"), fullPage: true });
  });

  test("admin drawer: Integrations is Admin > Integrations; API keys are in the account menu @mobile", async ({ page }) => {
    await signIn(page, ADMIN!);
    await go(page, "/dashboard");
    await page.getByRole("button", { name: "Open menu" }).click();
    const drawer = page.getByRole("dialog", { name: "Menu" });
    await expect(drawer.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Integrations" })).toHaveAttribute("href", "/admin/integrations");
    await drawer.getByRole("button", { name: /Account menu/ }).click();
    await follow(page, page.getByRole("menuitem", { name: "API keys and apps" }), /\/settings\/integrations$/);
  });
```

- [ ] **Step 2: Run them to verify they fail**

Run: `$S/ui-build/shell/e2e.sh -g "top bar|quick search|drawer|navigation drawer"`
Expected: FAIL (no top bar, no drawer, no quick search yet).

- [ ] **Step 3: Let CopyButton hide its label on small screens**

In `src/components/app/CopyButton.tsx`, make three replacements. Replace the signature line

```tsx
export function CopyButton({ text, label = "Copy link", variant = "secondary", size = "sm" }: { text: string; label?: string; variant?: ButtonVariant; size?: ButtonSize }) {
```

with

```tsx
export function CopyButton({
  text,
  label = "Copy link",
  variant = "secondary",
  size = "sm",
  iconOnlyBelowSm = false,
}: {
  text: string;
  label?: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Below 640 px show only the icon; the label stays the accessible name. */
  iconOnlyBelowSm?: boolean;
}) {
```

replace

```tsx
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
```

with

```tsx
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const shown = state === "copied" ? "Copied" : label;
```

and replace

```tsx
        {state === "copied" ? "Copied" : label}
```

with

```tsx
        {iconOnlyBelowSm ? (
          <>
            <span className="hidden sm:inline">{shown}</span>
            <span className="sr-only sm:hidden">{shown}</span>
          </>
        ) : (
          shown
        )}
```

Create `src/components/app/CopyMyLink.tsx`:

```tsx
import { CopyButton } from "@/components/app/CopyButton";

/** Copies the user's own booking page URL (`${APP_BASE_URL}/<slug>`), the page "View my booking page" opens. */
export function CopyMyLink({ url }: { url: string }) {
  return <CopyButton text={url} label="Copy my link" variant="secondary" size="md" iconOnlyBelowSm />;
}
```

- [ ] **Step 4: Write the drawer**

Create `src/components/app/MobileNav.tsx`:

```tsx
"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { Icon } from "@/components/ui/icons";
import { trapTab } from "@/components/ui/focus-trap";

/**
 * The menu drawer below 1024 px: a modal <dialog> opened with showModal(), so the page behind is
 * inert and Esc closes it. Focus moves to Close menu and Tab wraps inside. Mounted only while
 * open; AppShell closes it on navigation and returns focus to the menu button when it closes.
 */
export function MobileNav({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    closeRef.current?.focus();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label="Menu"
      onClose={onClose}
      onKeyDown={(e) => {
        if (ref.current) trapTab(e, ref.current);
      }}
      onClick={(e) => {
        if (e.target === ref.current) ref.current?.close();
      }}
      className="m-0 h-dvh max-h-dvh w-72 max-w-[85vw] border-0 border-r border-border bg-surface p-0 text-ink shadow-overlay backdrop:bg-navy/50"
    >
      <div className="flex h-full flex-col">
        <div className="flex justify-end px-3 pt-3">
          <button
            ref={closeRef}
            type="button"
            onClick={() => ref.current?.close()}
            className="inline-flex size-11 items-center justify-center rounded-lg text-navy transition-colors hover:bg-hover-tint"
          >
            <Icon name="close" className="size-6" />
            <span className="sr-only">Close menu</span>
          </button>
        </div>
        <div className="min-h-0 flex-1">{children}</div>
      </div>
    </dialog>
  );
}
```

- [ ] **Step 5: Write the top bar**

Create `src/components/app/TopBar.tsx`:

```tsx
"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { RefObject } from "react";
import { breadcrumb, type Nav } from "@/lib/nav";
import { Icon } from "@/components/ui/icons";
import { CopyMyLink } from "@/components/app/CopyMyLink";
import { brand } from "@/theme/brand";

/**
 * The top bar (64 px): below 1024 px the menu button and the logo; from 1024 px the breadcrumb
 * from the navigation ("Admin / People / Users"). Always the quick search button (Ctrl+K) and
 * Copy my link.
 */
export function TopBar({
  nav,
  myLink,
  menuOpen,
  menuButtonRef,
  onOpenMenu,
  onOpenSearch,
}: {
  nav: Nav;
  myLink: string;
  menuOpen: boolean;
  menuButtonRef: RefObject<HTMLButtonElement | null>;
  onOpenMenu: () => void;
  onOpenSearch: () => void;
}) {
  const pathname = usePathname();
  const crumbs = breadcrumb(nav, pathname);
  return (
    <header className="sticky top-0 z-30 flex h-16 shrink-0 items-center gap-2 border-b border-border bg-surface px-3 sm:gap-3 sm:px-6 lg:px-8">
      <button
        ref={menuButtonRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={menuOpen}
        onClick={onOpenMenu}
        className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-navy transition-colors hover:bg-hover-tint lg:hidden"
      >
        <Icon name="menu" className="size-6" />
        <span className="sr-only">Open menu</span>
      </button>
      <Link href="/dashboard" className="shrink-0 rounded-lg lg:hidden">
        <Image src={brand.logo.light.src} alt={`${brand.productName} dashboard`} width={brand.logo.light.width} height={brand.logo.light.height} className="h-7 w-auto" />
      </Link>
      {crumbs.length ? (
        <nav aria-label="Breadcrumb" className="hidden min-w-0 lg:block">
          <ol className="flex items-center gap-1.5 text-sm text-muted">
            {crumbs.map((c, i) => {
              const last = i === crumbs.length - 1;
              return (
                <li key={`${i}-${c.label}`} className="flex min-w-0 items-center gap-1.5">
                  {i > 0 ? <span aria-hidden="true">/</span> : null}
                  {c.href ? (
                    <Link href={c.href} className="truncate hover:text-primary hover:underline">
                      {c.label}
                    </Link>
                  ) : (
                    <span aria-current={last ? "page" : undefined} className={last ? "truncate font-semibold text-navy" : "truncate"}>
                      {c.label}
                    </span>
                  )}
                </li>
              );
            })}
          </ol>
        </nav>
      ) : null}
      <div className="ml-auto flex items-center gap-2">
        <button
          type="button"
          onClick={onOpenSearch}
          aria-keyshortcuts="Control+K Meta+K"
          className="flex h-11 min-w-11 items-center justify-center gap-2.5 rounded-lg border border-border bg-surface-alt px-3 text-sm text-muted transition-colors hover:border-primary/40 hover:text-navy sm:w-72 sm:justify-start lg:w-96"
        >
          <Icon name="search" className="size-4" strokeWidth={2} />
          <span className="hidden truncate sm:inline">Search pages, people and booking pages</span>
          <span className="sr-only sm:hidden">Search pages, people and booking pages</span>
          <kbd aria-hidden="true" className="ml-auto hidden rounded-md border border-border bg-surface px-1.5 py-0.5 font-sans text-xs text-ink md:inline">
            Ctrl K
          </kbd>
        </button>
        <CopyMyLink url={myLink} />
      </div>
    </header>
  );
}
```

- [ ] **Step 6: Write the full shell**

Replace the whole of `src/components/app/AppShell.tsx` with:

```tsx
"use client";

import { usePathname } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { navLinks, type Nav } from "@/lib/nav";
import type { AccountUser } from "@/components/app/AccountMenu";
import { CommandDialog } from "@/components/app/CommandDialog";
import { MobileNav } from "@/components/app/MobileNav";
import { Sidebar } from "@/components/app/Sidebar";
import { TopBar } from "@/components/app/TopBar";

export type AppShellProps = {
  nav: Nav;
  user: AccountUser;
  /** `${APP_BASE_URL}/<slug>`: View my booking page and Copy my link. */
  myLink: string;
  /** APP_BASE_URL, for the public links quick search copies. */
  appBaseUrl: string;
  /** The Sign in as banner, above the top bar. */
  banner: ReactNode;
  /** The Outlook reconnect banner, below the top bar. */
  notice: ReactNode;
  children: ReactNode;
};

/**
 * The internal app's frame: the sidebar (a 256 px column at 1024 px and wider, a drawer below),
 * the top bar and quick search (Ctrl+K, Cmd+K on macOS). The (app) layout renders it after
 * requireUser(). It only hides what a role cannot use; every page checks access itself.
 */
export function AppShell({ nav, user, myLink, appBaseUrl, banner, notice, children }: AppShellProps) {
  const pathname = usePathname();
  const [menuOpen, setMenuOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const links = useMemo(() => navLinks(nav), [nav]);

  // The drawer closes on navigation (state that follows a value is adjusted during render).
  const [shownPath, setShownPath] = useState(pathname);
  if (shownPath !== pathname) {
    setShownPath(pathname);
    setMenuOpen(false);
  }

  // The drawer is for narrow windows: close it when the window becomes 1024 px or wider.
  useEffect(() => {
    if (!menuOpen) return;
    const wide = window.matchMedia("(min-width: 1024px)");
    const onChange = () => {
      if (wide.matches) setMenuOpen(false);
    };
    wide.addEventListener("change", onChange);
    return () => wide.removeEventListener("change", onChange);
  }, [menuOpen]);

  // Ctrl+K (Cmd+K on macOS) opens quick search anywhere in the internal app.
  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setMenuOpen(false);
        setSearchOpen(true);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div className="flex min-h-screen flex-1">
      <div className="sticky top-0 hidden h-screen w-64 shrink-0 border-r border-border bg-surface lg:block">
        <Sidebar nav={nav} user={user} myLink={myLink} />
      </div>
      {menuOpen ? (
        <MobileNav
          onClose={() => {
            setMenuOpen(false);
            menuButtonRef.current?.focus();
          }}
        >
          <Sidebar nav={nav} user={user} myLink={myLink} />
        </MobileNav>
      ) : null}
      <div className="flex min-w-0 flex-1 flex-col">
        {banner}
        <TopBar
          nav={nav}
          myLink={myLink}
          menuOpen={menuOpen}
          menuButtonRef={menuButtonRef}
          onOpenMenu={() => setMenuOpen(true)}
          onOpenSearch={() => setSearchOpen(true)}
        />
        {notice}
        <main id="main" className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6 sm:py-8 lg:px-8">
          {children}
        </main>
      </div>
      <CommandDialog open={searchOpen} onClose={() => setSearchOpen(false)} items={links} appBaseUrl={appBaseUrl} />
    </div>
  );
}
```

- [ ] **Step 7: Run the tests to verify they pass**

Run: `pnpm typecheck && pnpm lint`, then the whole suite: `$S/ui-build/shell/e2e.sh` (both projects).
Expected: all pass, including "top bar", "quick search", "menu drawer @mobile", "navigation drawer @mobile" and the banner test that checks the page at 320 px (the top bar must not widen the page: only icons below 640 px).

- [ ] **Step 8: Commit**

```bash
git add src/components/app/TopBar.tsx src/components/app/MobileNav.tsx src/components/app/CopyMyLink.tsx src/components/app/CopyButton.tsx \
  src/components/app/AppShell.tsx tests/e2e/shell.internal.spec.ts tests/e2e/internal.spec.ts
git commit -m "Add the top bar, the menu drawer and Ctrl+K quick search

The top bar shows the breadcrumb from the navigation, the quick search
button and Copy my link. Below 1024 px a menu button opens the sidebar as a
modal drawer that takes focus, keeps Tab inside, closes on Esc and on
navigation and returns focus. Ctrl+K (Cmd+K) opens quick search anywhere in
the internal app.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv"
```

### Task SH3: SHELL verification and screenshots

- [ ] **Step 1: Unit, types, lint, integration and build**

```bash
pnpm test:unit && pnpm typecheck && pnpm lint && pnpm build
```

Expected: all pass.

- [ ] **Step 2: Screenshots at 1280 px and 390 px for admin, manager and agent**

Create `$S/ui-build/shell/shots.cjs`:

```js
// Screenshots of the app shell for review. Usage: node shots.cjs <base url> <out dir> <manager token>
const { chromium } = require("playwright");
const path = require("node:path");

const [base, out, managerToken] = process.argv.slice(2);
const people = [
  { who: "admin", token: "admin-smoke-token", pages: ["/dashboard", "/admin/users", "/admin/salesforce/jobs"], query: "ana" },
  { who: "manager", token: managerToken, pages: ["/dashboard", "/admin/audit"], query: "time" },
  { who: "agent", token: "user-smoke-token", pages: ["/dashboard", "/event-types"], query: "intro" },
];

(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome" });
  for (const { who, token, pages, query } of people) {
    for (const width of [1280, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 2 });
      await context.addCookies([{ name: "btc_session", value: token, domain: new URL(base).hostname, path: "/", httpOnly: true, sameSite: "Lax" }]);
      const page = await context.newPage();
      for (const p of pages) {
        await page.goto(base + p);
        await page.waitForLoadState("networkidle");
        await page.screenshot({ path: path.join(out, `${who}-${width}${p.replaceAll("/", "-")}.png`), fullPage: true });
      }
      await page.goto(base + "/dashboard");
      await page.waitForLoadState("networkidle");
      if (width === 390) {
        await page.getByRole("button", { name: "Open menu" }).click();
        await page.screenshot({ path: path.join(out, `${who}-${width}-drawer.png`) });
        await page.keyboard.press("Escape");
      } else {
        await page.getByRole("button", { name: /Account menu/ }).click();
        await page.screenshot({ path: path.join(out, `${who}-${width}-account-menu.png`) });
        await page.keyboard.press("Escape");
      }
      await page.keyboard.press("Control+k");
      await page.getByRole("combobox").fill(query);
      await page.waitForTimeout(800);
      await page.screenshot({ path: path.join(out, `${who}-${width}-quick-search.png`) });
      await context.close();
    }
  }
  await browser.close();
})();
```

Run it against a fresh database (the e2e suite changed data, for example it disconnected the admin's Outlook):

```bash
(cd $WT && scripts/e2e-internal-db.sh $DB)
psql -q postgres://postgres@127.0.0.1:54329/$DB -c "insert into app.sessions (id, user_id, expires_at) values (encode(sha256('manager-shots-token'::bytea), 'hex'), '55555555-5555-4555-8555-555555555555', now() + interval '1 hour')"
mkdir -p $S/ui-build/shell/review
node $S/ui-build/shell/shots.cjs http://localhost:$PORT $S/ui-build/shell/review manager-shots-token
ls $S/ui-build/shell/review
```

If `require("playwright")` fails, run it with `NODE_PATH=$WT/node_modules` and change the require to `@playwright/test`.

Expected: 30 PNG files. Open each with the Read tool and check: the sidebar items for each role match the spec tables (agent: five items with "My teams"; manager: "Admin" heading with Time off and Audit log; admin: Admin link and four groups); the current item has the blue-on-light-blue style; at 390 px there is no horizontal scroll, the top bar shows the menu button, logo, search icon and copy icon only; the drawer covers the left side with a dimmed page behind; the account menu opens above its button; quick search shows grouped results; text is legible (no light grey on white). Fix anything that differs from the spec or the mockups' layout, rerun the affected e2e tests, and commit the fix.

- [ ] **Step 3: Tear down and report**

Stop the dev server, drop `btc_ui_shell_e2e`. Report the branch `ui-shell`, its head commit, the e2e result (both projects) and the screenshot folder `/tmp/claude-0/-home-user-btcbookings/a62f2f8c-6908-5f5e-86c3-cfb9139fa6af/scratchpad/ui-build/shell/review`.

---
## Group USERS (after KIT and NAV, in parallel with SHELL): Admin > Users

Worktree: `/home/user/btcbookings/.claude/worktrees/ui-users`, branch `ui-users` from `ui-kit`, with `ui-nav` merged in. Integration database `btc_ui_users_it`; internal e2e database `btc_ui_users_e2e`, port 3853. This branch does not have the sidebar (SHELL builds it in parallel): the e2e tests here use only the Users page. Do not edit `tests/e2e/internal.spec.ts`, `src/app/(app)/layout.tsx` or `src/components/app/**`: SHELL changes them in parallel. The USERS files are listed in its tasks.

### Task U0: Worktree

- [ ] **Step 1: Create the worktree and bring in the filter helper**

```bash
cd /home/user/btcbookings
git worktree add .claude/worktrees/ui-users -b ui-users ui-kit
cd .claude/worktrees/ui-users
S=/tmp/claude-0/-home-user-btcbookings/a62f2f8c-6908-5f5e-86c3-cfb9139fa6af/scratchpad
printf 'Merge ui-nav into ui-users for the Users filter helper\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\nClaude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv\n' > $S/ui-build/users-merge-msg.txt
git merge --no-ff ui-nav -F $S/ui-build/users-merge-msg.txt
pnpm install --frozen-lockfile --prefer-offline
pnpm test:unit && pnpm typecheck
```

Expected: a clean merge (disjoint files); unit tests and typecheck pass. Build the e2e scripts ("Running the internal e2e suite", `LABEL=users`, `PORT=3853`, `DB=btc_ui_users_e2e`).

### Task U1: Role change messages

The current messages read "Bob Smith is now a agent." for agents. The Users page now reports them as toasts, so fix the wording.

**Files:**
- Modify: `src/app/(app)/admin/_actions/users.ts`
- Test: `tests/integration/users-role-action.test.ts`

- [ ] **Step 1: Write the failing test**

Create `tests/integration/users-role-action.test.ts`:

```ts
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";

// The real session code runs against the test database; only the request is stood in.
const req = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-forwarded-for": "203.0.113.9" }),
  cookies: async () => ({
    get: (name: string) => (req.token && name === "btc_session" ? { name, value: req.token } : undefined),
    set: () => undefined,
    delete: () => undefined,
  }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
}));

const { setRoleAction } = await import("@/app/(app)/admin/_actions/users");

const IDLE = { status: "idle" } as never;

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  req.token = undefined;
});

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
}

async function signIn(userId: string): Promise<void> {
  const token = `test-session-${userId}`;
  await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, now() + interval '1 day')`;
  req.token = token;
}

describe("Admin > Users role changes", () => {
  it("name the new role with the right article", async () => {
    const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
    const bob = await makeUser(sql, { name: "Bob Smith" });
    await signIn(admin.id);
    expect(await setRoleAction(IDLE, form({ userId: bob.id, role: "manager" }))).toMatchObject({ status: "success", message: "Bob Smith is now a manager." });
    expect(await setRoleAction(IDLE, form({ userId: bob.id, role: "user" }))).toMatchObject({ status: "success", message: "Bob Smith is now an agent." });
    expect(await setRoleAction(IDLE, form({ userId: bob.id, role: "admin" }))).toMatchObject({ status: "success", message: "Bob Smith is now an admin." });
  });

  it("say when the role is already set", async () => {
    const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
    const bob = await makeUser(sql, { name: "Bob Smith" });
    const mara = await makeUser(sql, { role: "manager", name: "Mara Manager" });
    await signIn(admin.id);
    expect(await setRoleAction(IDLE, form({ userId: bob.id, role: "user" }))).toMatchObject({ status: "success", message: "Bob Smith is already an agent." });
    expect(await setRoleAction(IDLE, form({ userId: mara.id, role: "manager" }))).toMatchObject({ status: "success", message: "Mara Manager is already a manager." });
  });

  it("keep the last admin", async () => {
    const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
    await signIn(admin.id);
    expect(await setRoleAction(IDLE, form({ userId: admin.id, role: "user" }))).toMatchObject({
      status: "error",
      message: "You are the last admin. Promote someone else before demoting yourself.",
    });
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_ui_users_it npx vitest run --project integration tests/integration/users-role-action.test.ts`
Expected: FAIL on "Bob Smith is now an agent." (received "Bob Smith is now a agent.") and "is already an agent.".

- [ ] **Step 3: Fix the wording**

In `src/app/(app)/admin/_actions/users.ts`:

Replace

```ts
import { ROLE_LABEL, ROLES } from "@/lib/permissions";

const schema = z.object({ userId: z.string().uuid(), role: z.enum(ROLES) });
```

with

```ts
import { ROLES, type Role } from "@/lib/permissions";

const schema = z.object({ userId: z.string().uuid(), role: z.enum(ROLES) });

/** A role with its article, as the messages say it ("an agent", "a manager", "an admin"). */
const ROLE_WITH_ARTICLE: Record<Role, string> = { user: "an agent", manager: "a manager", admin: "an admin" };
```

Replace

```ts
    if (target.role === role) return { message: `${target.name} is already ${role === "admin" ? "an admin" : `a ${ROLE_LABEL[role].toLowerCase()}`}.` };
```

with

```ts
    if (target.role === role) return { message: `${target.name} is already ${ROLE_WITH_ARTICLE[role]}.` };
```

Replace

```ts
    return { message: role === "admin" ? `${target.name} is now an admin.` : `${target.name} is now a ${ROLE_LABEL[role].toLowerCase()}.` };
```

with

```ts
    return { message: `${target.name} is now ${ROLE_WITH_ARTICLE[role]}.` };
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_ui_users_it npx vitest run --project integration tests/integration/users-role-action.test.ts tests/integration/offboarding.test.ts && pnpm typecheck && pnpm lint`
Expected: PASS (offboarding still passes; it exercises the same file).

- [ ] **Step 5: Commit**

```bash
git add "src/app/(app)/admin/_actions/users.ts" tests/integration/users-role-action.test.ts
git commit -m "Say \"an agent\" in Admin > Users role change messages

The messages read \"is now a agent\" for agents.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv"
```

### Task U2: The refreshed Users page

**Files:**
- Modify: `src/components/ui/Dialog.tsx` (controlled mode, Tab trap from KIT, refreshed radius and shadow)
- Modify: `src/app/(app)/admin/(admin-only)/users/DeactivateUser.tsx` (opened from the menu)
- Create: `src/app/(app)/admin/(admin-only)/users/UserRowActions.tsx`
- Modify: `src/app/(app)/admin/(admin-only)/users/page.tsx`
- Test: `tests/e2e/users.internal.spec.ts`

**Interfaces:**
- Consumes: `parseUserFilter`, `matchesUserFilter`, `countUserFilters`, `outlookState`, `USER_FILTERS`, `USER_FILTER_LABEL`, `userFilterParam`, `CalendarStatus` (NAV); `Menu`, `MenuItem`, `MenuLink`, `MenuActionItem`, `MenuSeparator`, `Avatar`, `StatusDot`, `FilterChips`, `Icon`, `trapTab` (KIT); helpers from `tests/e2e/internal-helpers.ts` (KIT).
- Produces: `Dialog` with `open`/`onOpenChange` and optional `trigger`; `DeactivateUser({ userId, name, upcomingBookings, open, onOpenChange })`; `UserRowActions`.

Spec (section 4, Admin > Users): role filter chips (All, Agents, Managers, Admins, Needs attention) via `?role=` with counts; each row shows an avatar, name and email, role badges, Outlook as a StatusDot, upcoming bookings and last sign-in; one visible action ("Sign in as" for eligible users, "Reactivate" for inactive users) plus a **More actions** menu: Add time off, the role changes ("Make agent", "Make manager", "Make admin", each hidden when it is the current role, none for the last admin), and "Deactivate…", which opens the existing confirmation dialog. The description is one sentence. Search keeps working and combines with the chips. Counts are over the users that match the search text.

- [ ] **Step 1: Write the failing e2e tests**

Create `tests/e2e/users.internal.spec.ts`:

```ts
import type { Page } from "@playwright/test";
import path from "node:path";
import { expect, test } from "./fixtures";
import { ADMIN, SHOTS, USER, go, signIn } from "./internal-helpers";

/**
 * Admin > Users: role filter chips with counts and search, one visible action per row, and the
 * More actions menu (keyboard, role change, time off, deactivate). Runs after internal.spec.ts
 * (the files run in name order) and undoes every change it makes.
 */
test.skip(!USER || !ADMIN, "E2E_USER_TOKEN and E2E_ADMIN_TOKEN are required");
test.beforeEach(async ({ page }) => signIn(page, ADMIN!));

const table = (page: Page) => page.getByRole("table", { name: /^Users/ });
const row = (page: Page, name: string) => table(page).getByRole("row", { name: new RegExp(name) });
const moreActions = (page: Page, name: string) => page.getByRole("button", { name: `More actions for ${name}` });
const menuOf = (page: Page, name: string) => page.getByRole("menu", { name: `More actions for ${name}` });
const chips = (page: Page) => page.getByRole("group", { name: "Filter by role" });

test("role chips filter the list, show counts and combine with the search", async ({ page }) => {
  await go(page, "/admin/users");
  await expect(chips(page).getByRole("link", { name: /^All/ })).toHaveAttribute("aria-current", "true");
  await expect(chips(page).getByRole("link", { name: "Managers 1" })).toBeVisible();
  await expect(chips(page).getByRole("link", { name: "Admins 1" })).toBeVisible();
  await page.screenshot({ path: path.join(SHOTS, "users-all.png"), fullPage: true });

  await chips(page).getByRole("link", { name: /^Managers/ }).click();
  await page.waitForURL(/\/admin\/users\?role=manager$/);
  await expect(chips(page).getByRole("link", { name: /^Managers/ })).toHaveAttribute("aria-current", "true");
  await expect(table(page).locator("tbody tr")).toHaveCount(1);
  await expect(row(page, "Mara Manager")).toBeVisible();

  await go(page, "/admin/users?role=attention");
  await expect(row(page, "Bob Smith")).toBeVisible(); // broken Outlook
  await expect(row(page, "Carla Diaz")).toBeVisible(); // never connected
  await expect(row(page, "Ana Lopez")).toHaveCount(0); // connected
  await expect(row(page, "Ivan Inactive")).toHaveCount(0); // inactive, no upcoming bookings

  await page.getByLabel("Search users").fill("carla");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.waitForURL(/\/admin\/users\?role=attention&q=carla$/);
  await expect(table(page).locator("tbody tr")).toHaveCount(1);
  await expect(row(page, "Carla Diaz")).toBeVisible();
  await expect(chips(page).getByRole("link", { name: /^All/ })).toHaveAttribute("href", "/admin/users?q=carla");
  await expect(chips(page).getByRole("link", { name: "Agents 1" })).toHaveAttribute("href", "/admin/users?q=carla&role=agent");
});

test("each row shows one visible action and a More actions menu", async ({ page }) => {
  await go(page, "/admin/users");
  await expect(row(page, "Ana Lopez").getByRole("button", { name: "Sign in as Ana Lopez" })).toBeVisible();
  await expect(row(page, "Ana Lopez").getByText("Connected", { exact: true })).toBeVisible();
  await expect(row(page, "Bob Smith").getByText("Needs reconnect", { exact: true })).toBeVisible();
  await expect(row(page, "Ivan Inactive").getByRole("button", { name: "Reactivate Ivan Inactive" })).toBeVisible();
  await expect(row(page, "Ivan Inactive").getByRole("button", { name: /^Sign in as/ })).toHaveCount(0);
  for (const name of ["Ana Lopez", "Bob Smith", "Carla Diaz", "Mara Manager", "Ivan Inactive", "Mike Perticone"]) {
    await expect(moreActions(page, name)).toBeVisible();
  }
  // No other row buttons: role changes, time off and deactivate are in the menu.
  await expect(table(page).getByRole("button", { name: /^Make / })).toHaveCount(0);
  await expect(table(page).getByRole("button", { name: /^Deactivate/ })).toHaveCount(0);
});

test("More actions works with the keyboard", async ({ page }) => {
  await go(page, "/admin/users");
  const trigger = moreActions(page, "Bob Smith");
  await trigger.focus();
  await page.keyboard.press("Enter");
  const menu = menuOf(page, "Bob Smith");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem")).toHaveText(["Add time off", "Make manager", "Make admin", "Deactivate…"]);
  await expect(menu.getByRole("menuitem", { name: "Add time off" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: "Make manager" })).toBeFocused();
  await page.keyboard.press("End");
  await expect(menu.getByRole("menuitem", { name: "Deactivate…" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: "Add time off" })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(menu.getByRole("menuitem", { name: "Deactivate…" })).toBeFocused();
  await page.keyboard.press("Home");
  await expect(menu.getByRole("menuitem", { name: "Add time off" })).toBeFocused();
  await page.screenshot({ path: path.join(SHOTS, "users-more-actions.png") });
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(trigger).toBeFocused();

  // A click outside closes it.
  await trigger.click();
  await expect(menu).toBeVisible();
  await page.getByRole("heading", { level: 1, name: "Users" }).click();
  await expect(menu).toBeHidden();
});

test("a role change from the menu, and back", async ({ page }) => {
  await go(page, "/admin/users");
  await moreActions(page, "Bob Smith").focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowDown");
  await expect(menuOf(page, "Bob Smith").getByRole("menuitem", { name: "Make manager" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Bob Smith is now a manager.")).toBeVisible();
  await expect(row(page, "Bob Smith").getByText("Manager", { exact: true })).toBeVisible();

  await moreActions(page, "Bob Smith").click();
  const menu = menuOf(page, "Bob Smith");
  await expect(menu.getByRole("menuitem")).toHaveText(["Add time off", "Make agent", "Make admin", "Deactivate…"]);
  await menu.getByRole("menuitem", { name: "Make agent" }).click();
  await expect(page.getByText("Bob Smith is now an agent.")).toBeVisible();
  await expect(row(page, "Bob Smith").getByText("Agent", { exact: true })).toBeVisible();
});

test("Add time off opens Admin > Time off for that person", async ({ page }) => {
  await go(page, "/admin/users");
  await moreActions(page, "Carla Diaz").click();
  await menuOf(page, "Carla Diaz").getByRole("menuitem", { name: "Add time off" }).click();
  await page.waitForURL(/\/admin\/time-off\?user=44444444-4444-4444-8444-444444444444$/);
});

test("Reactivate is the visible action of an inactive user; Deactivate… in the menu confirms first", async ({ page }) => {
  await go(page, "/admin/users");
  await row(page, "Ivan Inactive").getByRole("button", { name: "Reactivate Ivan Inactive" }).click();
  await expect(page.getByText(/Ivan Inactive is active again\./)).toBeVisible();

  const trigger = moreActions(page, "Ivan Inactive");
  await trigger.focus();
  await page.keyboard.press("ArrowUp");
  await expect(menuOf(page, "Ivan Inactive").getByRole("menuitem", { name: "Deactivate…" })).toBeFocused();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Deactivate Ivan Inactive?" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Ivan Inactive hosts no upcoming bookings.");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await trigger.click();
  await menuOf(page, "Ivan Inactive").getByRole("menuitem", { name: "Deactivate…" }).click();
  await dialog.getByRole("button", { name: "Deactivate", exact: true }).click();
  await expect(page.getByText(/Ivan Inactive is deactivated\./)).toBeVisible();
  await expect(row(page, "Ivan Inactive").getByRole("button", { name: "Reactivate Ivan Inactive" })).toBeVisible();
});

test("the last admin's menu has no role changes and no Deactivate", async ({ page }) => {
  await go(page, "/admin/users");
  await moreActions(page, "Mike Perticone").click();
  await expect(menuOf(page, "Mike Perticone").getByRole("menuitem")).toHaveText(["Add time off"]);
  await expect(row(page, "Mike Perticone").getByText("Last admin")).toBeVisible();
});
```

- [ ] **Step 2: Run them to verify they fail**

Recreate `btc_ui_users_e2e`, start the dev server, then run `$S/ui-build/users/e2e.sh --project desktop tests/e2e/users.internal.spec.ts`.
Expected: FAIL (no "Filter by role" group, no "More actions" buttons).

- [ ] **Step 3: Give Dialog a controlled mode**

Replace the whole of `src/components/ui/Dialog.tsx` with:

```tsx
"use client";

import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { buttonClass, type ButtonSize, type ButtonVariant } from "@/components/ui/Button";
import { trapTab } from "@/components/ui/focus-trap";
import { cn } from "@/lib/cn";

const DialogClose = createContext<() => void>(() => {});

/** Returns a function that closes the surrounding Dialog. */
export function useDialogClose(): () => void {
  return useContext(DialogClose);
}

/** Button that closes the surrounding Dialog. */
export function DialogCloseButton({ children, variant = "secondary" }: { children: ReactNode; variant?: ButtonVariant }) {
  const close = useDialogClose();
  return (
    <button type="button" className={buttonClass(variant)} onClick={close}>
      {children}
    </button>
  );
}

/**
 * Modal dialog built on the native <dialog> element opened with showModal(), which makes the
 * rest of the page inert and closes on Escape; Tab wraps inside it (trapTab).
 *
 * - With `trigger`, the dialog renders its own button and opens from it.
 * - Without `trigger`, it is controlled by `open` and `onOpenChange`, for example when a menu
 *   item opens it.
 *
 * Focus returns on close to the trigger or, when controlled, to the element that had focus when
 * the dialog opened (for example the menu button).
 */
export function Dialog({
  trigger,
  triggerVariant = "secondary",
  triggerSize = "md",
  title,
  description,
  children,
  className,
  open: openProp,
  onOpenChange,
}: {
  trigger?: ReactNode;
  triggerVariant?: ButtonVariant;
  triggerSize?: ButtonSize;
  title: string;
  description?: ReactNode;
  children: ReactNode;
  className?: string;
  /** Controlled mode: whether the dialog is open. Use with onOpenChange and without trigger. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const id = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const [openState, setOpenState] = useState(false);
  const open = openProp ?? openState;

  const setOpen = useCallback(
    (value: boolean) => {
      setOpenState(value);
      onOpenChange?.(value);
    },
    [onOpenChange],
  );

  const close = useCallback(() => {
    ref.current?.close();
  }, []);

  useEffect(() => {
    const d = ref.current;
    if (!d || !open || d.open) return;
    returnTo.current = triggerRef.current ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    d.showModal();
  }, [open]);

  return (
    <>
      {trigger !== undefined ? (
        <button ref={triggerRef} type="button" className={buttonClass(triggerVariant, triggerSize)} onClick={() => setOpen(true)} aria-haspopup="dialog">
          {trigger}
        </button>
      ) : null}
      {open ? (
        <dialog
          ref={ref}
          aria-labelledby={`${id}-title`}
          aria-describedby={description ? `${id}-desc` : undefined}
          onClose={() => {
            setOpen(false);
            returnTo.current?.focus();
          }}
          onKeyDown={(e) => {
            if (ref.current) trapTab(e, ref.current);
          }}
          onClick={(e) => {
            if (e.target === ref.current) close();
          }}
          className={cn(
            "m-auto w-[min(32rem,calc(100vw-2rem))] rounded-card border border-border bg-surface p-0 text-ink shadow-overlay backdrop:bg-navy/50",
            className,
          )}
        >
          <div className="flex items-start justify-between gap-4 border-b border-border px-5 py-4">
            <div>
              <h2 id={`${id}-title`} className="text-lg font-semibold">
                {title}
              </h2>
              {description ? (
                <p id={`${id}-desc`} className="mt-1 text-sm text-muted">
                  {description}
                </p>
              ) : null}
            </div>
            <button type="button" onClick={close} className="rounded-md p-1 text-muted hover:bg-surface-alt hover:text-navy" aria-label="Close dialog">
              <svg aria-hidden="true" viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </div>
          <DialogClose value={close}>
            <div className="px-5 py-4">{children}</div>
          </DialogClose>
        </dialog>
      ) : null}
    </>
  );
}
```

Run `grep -rln "<Dialog\b" src` and confirm every existing caller passes `trigger` (they do today: `ConfirmAction`, `SlackForms`, `GoLiveAll`, `MemberControls`, `CancelBooking`, the Slack and team pages); their behaviour is unchanged.

- [ ] **Step 4: Open the deactivate confirmation from the menu**

Replace the whole of `src/app/(app)/admin/(admin-only)/users/DeactivateUser.tsx` with:

```tsx
"use client";

import { Dialog, DialogCloseButton } from "@/components/ui/Dialog";
import { ActionForm } from "@/components/ui/Form";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { Notice } from "@/components/ui/Toast";
import { setUserActiveAction } from "../../_actions/users";

/**
 * Confirms deactivating a user. Opened by "Deactivate…" in the row's More actions menu
 * (UserRowActions), so it is controlled by `open`. It states what deactivation ends and how many
 * upcoming bookings the user hosts, because deactivation does not move or cancel them.
 */
export function DeactivateUser({
  userId,
  name,
  upcomingBookings,
  open,
  onOpenChange,
}: {
  userId: string;
  name: string;
  upcomingBookings: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Deactivate ${name}?`}
      description="They are signed out everywhere, their API keys and connected apps (such as Claude) stop working, and they cannot sign in again. Round-robin skips them and their personal booking pages stop taking bookings. You can reactivate them later; revoked keys stay revoked."
    >
      <ActionForm action={setUserActiveAction} className="flex flex-col gap-4">
        <input type="hidden" name="userId" value={userId} />
        <input type="hidden" name="active" value="false" />
        {upcomingBookings ? (
          <Notice tone="warning" title={`${name} hosts ${upcomingBookings} upcoming booking${upcomingBookings === 1 ? "" : "s"}.`}>
            Deactivating does not move or cancel them. Reassign them first (for team pages, pause {name} on the team with the reassign policy) or cancel them from Bookings.
          </Notice>
        ) : (
          <p className="text-sm text-muted">{name} hosts no upcoming bookings.</p>
        )}
        <div className="flex justify-end gap-2">
          <DialogCloseButton>Cancel</DialogCloseButton>
          <SubmitButton variant="danger" pendingLabel="Deactivating…">
            Deactivate
          </SubmitButton>
        </div>
      </ActionForm>
    </Dialog>
  );
}
```

- [ ] **Step 5: Write the row actions**

Create `src/app/(app)/admin/(admin-only)/users/UserRowActions.tsx`:

```tsx
"use client";

import { useState } from "react";
import { ActionButton } from "@/components/app/ActionButton";
import { Icon } from "@/components/ui/icons";
import { Menu, MenuActionItem, MenuItem, MenuLink, MenuSeparator } from "@/components/ui/Menu";
import { ROLE_LABEL, type Role } from "@/lib/permissions";
import { startImpersonationAction } from "@/app/(app)/_actions/impersonation";
import { setRoleAction, setUserActiveAction } from "../../_actions/users";
import { DeactivateUser } from "./DeactivateUser";

const ROLE_ORDER: Role[] = ["user", "manager", "admin"];

/**
 * The actions of one Admin > Users row: one visible action (Sign in as for eligible users,
 * Reactivate for inactive users) and a More actions menu with Add time off, the role changes
 * (none for the last admin) and Deactivate…, which opens the confirmation dialog. The server
 * actions check everything again (requireAdmin(), last-admin lock, self-deactivation).
 */
export function UserRowActions({
  user,
  isSelf,
  lastAdmin,
  canSignInAs,
}: {
  user: { id: string; name: string; role: Role; isActive: boolean; upcoming: number };
  isSelf: boolean;
  lastAdmin: boolean;
  canSignInAs: boolean;
}) {
  const [deactivating, setDeactivating] = useState(false);
  const canDeactivate = user.isActive && !isSelf && !lastAdmin;
  return (
    <div className="flex items-center justify-end gap-1.5">
      {canSignInAs ? (
        <ActionButton action={startImpersonationAction} hidden={{ userId: user.id }} size="sm" variant="ghost" pendingLabel="Signing in…">
          Sign in as
          <span className="sr-only"> {user.name}</span>
        </ActionButton>
      ) : null}
      {!user.isActive ? (
        <ActionButton action={setUserActiveAction} hidden={{ userId: user.id, active: "true" }} size="sm" variant="secondary" pendingLabel="Saving…">
          Reactivate
          <span className="sr-only"> {user.name}</span>
        </ActionButton>
      ) : null}
      <Menu
        label={`More actions for ${user.name}`}
        trigger={<Icon name="more" className="size-5" strokeWidth={2.5} />}
        triggerClassName="inline-flex size-10 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-ink transition-colors hover:bg-hover-tint aria-expanded:border-primary aria-expanded:bg-primary-tint aria-expanded:text-primary"
        panelClassName="w-56"
      >
        {user.isActive ? <MenuLink href={`/admin/time-off?user=${user.id}`}>Add time off</MenuLink> : null}
        {lastAdmin
          ? null
          : ROLE_ORDER.filter((r) => r !== user.role).map((r) => (
              <MenuActionItem key={r} action={setRoleAction} hidden={{ userId: user.id, role: r }}>
                Make {ROLE_LABEL[r].toLowerCase()}
              </MenuActionItem>
            ))}
        {canDeactivate ? (
          <>
            <MenuSeparator />
            <MenuItem tone="danger" onSelect={() => setDeactivating(true)}>
              Deactivate…
            </MenuItem>
          </>
        ) : null}
      </Menu>
      {canDeactivate ? (
        <DeactivateUser userId={user.id} name={user.name} upcomingBookings={user.upcoming} open={deactivating} onOpenChange={setDeactivating} />
      ) : null}
    </div>
  );
}
```

- [ ] **Step 6: Rewrite the page**

Replace the whole of `src/app/(app)/admin/(admin-only)/users/page.tsx` with:

```tsx
import type { Metadata } from "next";
import { requireAdmin } from "@/server/auth/session";
import { withSessionUser } from "@/server/db/client";
import { PageHeader } from "@/components/ui/PageHeader";
import { Card } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { Avatar } from "@/components/ui/Avatar";
import { StatusDot } from "@/components/ui/StatusDot";
import { FilterChips } from "@/components/ui/FilterChips";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/Table";
import { Input } from "@/components/ui/Field";
import { Button } from "@/components/ui/Button";
import { ActionButton } from "@/components/app/ActionButton";
import { formatRelative } from "@/lib/format";
import { decideLinkRequestAction } from "../../_actions/users";
import { listPendingLinkRequests } from "@/server/auth/link-requests";
import { upcomingHostedBookings } from "@/server/auth/admin";
import { ROLE_LABEL, type Role } from "@/lib/permissions";
import { canBeImpersonated } from "@/lib/impersonation";
import {
  countUserFilters,
  matchesUserFilter,
  outlookState,
  parseUserFilter,
  USER_FILTER_LABEL,
  USER_FILTERS,
  userFilterParam,
  type CalendarStatus,
} from "@/lib/users-filter";
import { UserRowActions } from "./UserRowActions";

export const metadata: Metadata = { title: "Users" };

type UserRow = {
  id: string;
  name: string;
  email: string;
  role: Role;
  is_active: boolean;
  last_login_at: Date | null;
  photo_url: string | null;
  calendar: CalendarStatus;
  seeded: boolean;
};

export default async function UsersPage({ searchParams }: { searchParams: Promise<{ q?: string | string[]; role?: string | string[] }> }) {
  const user = await requireAdmin();
  const sp = await searchParams;
  const q = (typeof sp.q === "string" ? sp.q : "").trim().slice(0, 100);
  const filter = parseUserFilter(sp.role);
  const like = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;

  const { users, adminCount, linkRequests, upcoming } = await withSessionUser(user, async (tx) => {
    const users = await tx<UserRow[]>`
      select u.id, u.name, u.email, u.role, u.is_active, u.last_login_at, u.photo_url, cc.status as calendar,
             exists (select 1 from app.admin_seeds s where s.email = u.email) as seeded
      from app.users u left join app.calendar_connections cc on cc.user_id = u.id
      ${q ? tx`where u.name ilike ${like} or u.email ilike ${like}` : tx``}
      order by u.role desc, u.name
      limit 500
    `;
    const [{ n }] = await tx<{ n: number }[]>`select count(*)::int as n from app.users where role = 'admin' and is_active`;
    const linkRequests = await listPendingLinkRequests(tx);
    const upcoming = await upcomingHostedBookings(tx, users.map((u) => u.id));
    return { users, adminCount: n, linkRequests, upcoming };
  });

  // Chips count the users that match the search text; the table shows the chosen chip's users.
  const rows = users.map((u) => {
    const hosting = upcoming.get(u.id) ?? 0;
    return { ...u, hosting, filterRow: { role: u.role, isActive: u.is_active, calendar: u.calendar, upcoming: hosting } };
  });
  const counts = countUserFilters(rows.map((r) => r.filterRow));
  const shown = rows.filter((r) => matchesUserFilter(r.filterRow, filter));

  return (
    <>
      <PageHeader title="Users" description="Roles, Outlook connections and access for everyone who signs in." />
      {linkRequests.length ? (
        <Card className="mb-6">
          <h2 className="text-base font-semibold text-navy">Sign-ins waiting for confirmation</h2>
          <p className="mt-1 text-sm text-muted">
            These people signed in with a Microsoft account whose name matches an account imported from Calendly, but whose email does not. Confirm only when the imported account belongs to the person who signed in. Rejecting gives them a new, empty account at their next sign-in.
          </p>
          <Table caption={`Pending confirmations (${linkRequests.length})`}>
            <THead>
              <TR>
                <TH>Signed in as</TH>
                <TH>Imported account</TH>
                <TH>Last attempt</TH>
                <TH>
                  <span className="sr-only">Actions</span>
                </TH>
              </TR>
            </THead>
            <TBody>
              {linkRequests.map((r) => (
                <TR key={r.id}>
                  <TD>
                    <div className="font-medium text-navy">{r.name}</div>
                    <div className="text-xs text-muted">{r.email}</div>
                  </TD>
                  <TD>
                    <div className="font-medium text-navy">{r.imported_name}</div>
                    <div className="text-xs text-muted">{r.imported_email}</div>
                    <span className="mt-1 flex flex-wrap gap-1">
                      {r.imported_role !== "user" ? <Badge tone="navy">{ROLE_LABEL[r.imported_role as keyof typeof ROLE_LABEL] ?? r.imported_role}</Badge> : null}
                      {r.team_admin_of > 0 ? <Badge tone="primary">Team admin of {r.team_admin_of}</Badge> : null}
                    </span>
                  </TD>
                  <TD>
                    {formatRelative(r.last_requested_at)}
                    {r.attempts > 1 ? <span className="text-xs text-muted"> ({r.attempts} attempts)</span> : null}
                  </TD>
                  <TD>
                    <span className="flex flex-wrap gap-1">
                      <ActionButton action={decideLinkRequestAction} hidden={{ requestId: r.id, decision: "approve" }} size="sm" variant="subtle" pendingLabel="Saving…">
                        Confirm and link
                        <span className="sr-only"> {r.email}</span>
                      </ActionButton>
                      <ActionButton action={decideLinkRequestAction} hidden={{ requestId: r.id, decision: "reject" }} size="sm" variant="secondary" pendingLabel="Saving…">
                        Not the same person
                        <span className="sr-only"> {r.email}</span>
                      </ActionButton>
                    </span>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </Card>
      ) : null}
      <div className="mb-4 flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
        <FilterChips
          label="Filter by role"
          param="role"
          basePath="/admin/users"
          params={{ q: q || null }}
          selected={userFilterParam(filter)}
          chips={USER_FILTERS.map((f) => ({ value: userFilterParam(f), label: USER_FILTER_LABEL[f], count: counts[f] }))}
        />
        <form method="get" role="search" className="flex items-end gap-2">
          {filter !== "all" ? <input type="hidden" name="role" value={filter} /> : null}
          <Input label="Search users" name="q" defaultValue={q} placeholder="Name or email" wrapperClassName="w-full sm:w-72" />
          <Button type="submit" variant="secondary">
            Search
          </Button>
        </form>
      </div>
      <Card>
        {shown.length ? (
          <Table caption={`Users (${shown.length})`}>
            <THead>
              <TR>
                <TH>User</TH>
                <TH>Role</TH>
                <TH>Outlook</TH>
                <TH>Upcoming</TH>
                <TH>Last sign-in</TH>
                <TH>
                  <span className="sr-only">Actions</span>
                </TH>
              </TR>
            </THead>
            <TBody>
              {shown.map((u) => {
                // adminCount counts active admins only; an inactive admin is never the last one.
                const lastAdmin = u.role === "admin" && u.is_active && adminCount <= 1;
                const outlook = outlookState(u.calendar);
                return (
                  <TR key={u.id} className="align-middle">
                    <TD>
                      <div className="flex items-center gap-3">
                        <Avatar name={u.name} photoUrl={u.photo_url} muted={!u.is_active} />
                        <div className="min-w-0">
                          <div className="font-semibold text-navy">
                            {u.name} {u.id === user.id ? <span className="text-xs font-normal text-muted">(you)</span> : null}
                          </div>
                          <div className="truncate text-xs text-muted">{u.email}</div>
                        </div>
                      </div>
                    </TD>
                    <TD>
                      <span className="flex flex-wrap items-center gap-1">
                        <Badge tone={u.role === "admin" ? "navy" : u.role === "manager" ? "primary" : "neutral"}>{ROLE_LABEL[u.role]}</Badge>
                        {!u.is_active ? <Badge tone="danger">Inactive</Badge> : null}
                        {u.seeded ? (
                          <Badge tone="primary" title="Promoted to admin on every sign-in">
                            Seeded
                          </Badge>
                        ) : null}
                        {lastAdmin ? <Badge title="At least one admin must remain">Last admin</Badge> : null}
                      </span>
                    </TD>
                    <TD>
                      <StatusDot tone={outlook.tone}>{outlook.label}</StatusDot>
                    </TD>
                    <TD>
                      <span className="inline-flex items-center gap-2">
                        <span className="font-semibold tabular-nums text-navy">{u.hosting}</span>
                        {u.hosting && !u.is_active ? (
                          <Badge tone="warning" title="Reassign or cancel the bookings of an inactive user.">
                            Reassign
                          </Badge>
                        ) : null}
                      </span>
                    </TD>
                    <TD className="text-muted">{formatRelative(u.last_login_at)}</TD>
                    <TD>
                      <UserRowActions
                        user={{ id: u.id, name: u.name, role: u.role, isActive: u.is_active, upcoming: u.hosting }}
                        isSelf={u.id === user.id}
                        lastAdmin={lastAdmin}
                        canSignInAs={u.id !== user.id && canBeImpersonated({ role: u.role, isActive: u.is_active })}
                      />
                    </TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
        ) : (
          <p className="px-5 py-10 text-center text-sm text-muted">No users match this filter{q ? " and search" : ""}.</p>
        )}
      </Card>
      <p className="mt-3 text-xs text-muted">Demoting a seeded admin removes their seed. Emails listed in the ADMIN_EMAILS setting are promoted again at their next sign-in.</p>
    </>
  );
}
```

- [ ] **Step 7: Run the tests to verify they pass**

Run: `pnpm typecheck && pnpm lint`, then `$S/ui-build/users/e2e.sh --project desktop tests/e2e/users.internal.spec.ts`.
Expected: PASS (7 tests). Then the whole suite on a fresh database: recreate `btc_ui_users_e2e` and run `$S/ui-build/users/e2e.sh` (both projects). Expected: PASS, in particular the "admin signed in as an agent" tests that click "Sign in as {name}" on this page and the dialogs elsewhere (Disconnect Outlook, Cancel booking) that use the changed `Dialog`.

- [ ] **Step 8: Commit**

```bash
git add src/components/ui/Dialog.tsx "src/app/(app)/admin/(admin-only)/users/DeactivateUser.tsx" "src/app/(app)/admin/(admin-only)/users/UserRowActions.tsx" \
  "src/app/(app)/admin/(admin-only)/users/page.tsx" tests/e2e/users.internal.spec.ts
git commit -m "Refresh Admin > Users: role chips, one action per row and a More actions menu

Role filter chips (All, Agents, Managers, Admins, Needs attention) with
counts combine with the search. Each row shows an avatar, role badges,
Outlook as a status dot, upcoming bookings and last sign-in, one visible
action (Sign in as or Reactivate) and a More actions menu with Add time off,
the role changes and Deactivate…, which opens the existing confirmation.
Dialog gains a controlled mode for that.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv"
```

### Task U3: USERS verification

- [ ] **Step 1: Run the checks**

```bash
pnpm test:unit && pnpm typecheck && pnpm lint && pnpm build
env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_ui_users_it pnpm test:integration
```

Expected: all pass.

- [ ] **Step 2: Look at the page**

Open `$S/ui-build/users/shots/users-all.png` and `users-more-actions.png` with the Read tool and compare them with `Main.dc.html` (layout only): chips on the left, search on the right; avatar, name and email; badges; status dot with words; numbers; one visible action and the "…" button; the open menu is not clipped by the table. Fix differences in layout, then rerun the users spec.

- [ ] **Step 3: Tear down and report**

Stop the dev server; drop `btc_ui_users_e2e` and `btc_ui_users_it`. Report the branch `ui-users`, its head commit and the results.

---
## Group INTEGRATE (after SHELL and USERS): merge, docs, full suites, screenshots

Works in `/home/user/btcbookings/.claude/worktrees/ui-refresh` on `ui-refresh`. Integration database `btc_ui_int_it`; internal e2e `btc_ui_int_e2e` on port 3854; public e2e `btc_ui_int_pub` on port 3855.

### Task I1: Merge SHELL and USERS

- [ ] **Step 1: Merge**

```bash
cd /home/user/btcbookings/.claude/worktrees/ui-refresh
git status --short            # expected: empty
S=/tmp/claude-0/-home-user-btcbookings/a62f2f8c-6908-5f5e-86c3-cfb9139fa6af/scratchpad
for b in ui-shell ui-users; do
  printf 'Merge %s into ui-refresh\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\nClaude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv\n' "$b" > $S/ui-build/merge-msg.txt
  git merge --no-ff "$b" -F $S/ui-build/merge-msg.txt || break
done
git log --oneline --graph -12
```

Expected: no conflicts. SHELL and USERS touch different files: SHELL owns the layouts, `src/components/app/*` and `tests/e2e/internal.spec.ts`; USERS owns `src/components/ui/Dialog.tsx`, the Users page folder, `src/app/(app)/admin/_actions/users.ts` and `tests/e2e/users.internal.spec.ts`. If a conflict appears, keep both sides' intent, and record the resolution in the merge commit message.

- [ ] **Step 2: Check the merged code**

```bash
pnpm install --frozen-lockfile --prefer-offline
pnpm test:unit && pnpm typecheck && pnpm lint
grep -rn "AppNav\|AdminNav\|Main mobile" src tests
```

Expected: checks pass; the grep prints nothing.

### Task I2: Documentation

Org rule: a build is not complete until the docs describe it. All docs in plain, professional English.

**Files:**
- Modify: `README.md`, `docs/internal-ui.md`, `docs/audit-log.md`, `docs/api-and-mcp.md`, `docs/runbook.md`

- [ ] **Step 1: README.md**

1. In "## Contents", after `- [Operations](#operations)`, add `- [Internal app navigation](#internal-app-navigation)`.
2. Insert this section immediately before `## REST API and MCP server`:

```markdown
## Internal app navigation

- **Sidebar.** Every internal page has a left sidebar (below 1024 px a drawer opened from the menu button): Dashboard, Bookings, Booking pages, Availability and Teams ("My teams" for agents). Admins also get **Admin** (the overview) and the People, Booking flow, Connections and System groups; managers get Time off and Audit log under "Admin". The items come from `navFor(role)` in `src/lib/nav.ts`, which uses `src/lib/permissions.ts`. The sidebar only hides what a role cannot open; every page still checks access on the server.
- **Top bar.** The breadcrumb, quick search and **Copy my link** (copies `<APP_BASE_URL>/<slug>`).
- **Quick search.** Ctrl+K (Cmd+K on macOS) or the search button. Results: Go to (the pages in your sidebar), People (admins only; opens Admin > Users for that person) and Booking pages (only pages on your Booking pages list; Enter opens it, Shift+Enter copies its public link). It reads `GET /api/search?q=` (signed-in users only, under row-level security, never cached).
- **Account menu** (bottom of the sidebar): your name and email, **View my booking page**, **API keys and apps** (admins only; Settings > Integrations, `/settings/integrations`) and **Sign out**. **Integrations** in the sidebar is Admin > Integrations.
- **Admin > Users.** Role filter chips (All, Agents, Managers, Admins, Needs attention) combine with the search. Each row has one visible action (Sign in as, or Reactivate for an inactive user) and a **More actions** menu with Add time off, the role changes and Deactivate….

No migration or environment variable is involved. Details: [`docs/internal-ui.md`](docs/internal-ui.md) ("Navigation").
```

3. Replace

```
Configure it at **Admin > Home page** (`/admin/home-routing`)
```

with

```
Configure it at **Admin > Home page routing** (`/admin/home-routing`)
```

4. Replace `**Admin > Users > Deactivate** ends` with `**Admin > Users > More actions > Deactivate…** ends`.
5. Replace

```
or open **Settings > Integrations**; agents and managers have no Integrations link, the page sends them to the dashboard
```

with

```
or open **Settings > Integrations** (**API keys and apps** in the account menu); agents and managers do not get that menu item, the page sends them to the dashboard
```

6. Replace `and see their recent requests, under **Settings > Integrations**.` with `and see their recent requests, under **Settings > Integrations** (account menu > API keys and apps).`
7. In "## Project layout", after the `src/proxy.ts` line, add:

```
src/lib/nav.ts          sidebar, breadcrumb and quick search navigation per role
src/server/search.ts    quick search (GET /api/search): people for admins, booking pages per role
```

- [ ] **Step 2: docs/internal-ui.md**

1. In the routes table row for `/settings/integrations`, replace `and the main navigation shows the Integrations link only to admins` with `and the account menu offers it ("API keys and apps") only to admins`.
2. Add a row after it:

```markdown
| `GET /api/search?q=` | signed in | Quick search results; see [Navigation](#navigation) |
```

3. Replace

```
The admin navigation shows managers only the audit log and time off.
```

with

```
The sidebar shows managers only the audit log and time off (`navFor()` in `src/lib/nav.ts`).
```

4. Insert this section before `## Patterns`:

```markdown
## Navigation

`src/app/(app)/layout.tsx` calls `requireUser()` and renders `AppShell` (`src/components/app/AppShell.tsx`) with `navFor(user.role)` from `src/lib/nav.ts`. Hidden navigation is never the control: every page and action checks access on the server.

- **Sidebar** (`Sidebar.tsx`): one `<nav aria-label="Main">` with Dashboard, Bookings, Booking pages, Availability and Teams ("My teams" for agents); for admins the **Admin** overview link and the People (Users, Time off), Booking flow (Home page routing, Lead routing (ISO), Import), Connections (Integrations, Salesforce jobs, Sync status, Webhooks) and System (Settings, Audit log, Errors) groups; for managers a plain "Admin" heading with Time off and Audit log. The current page's item has `aria-current="page"`: the longest path-prefix match (`activeItem()`), so pages without their own item select their parent (`/admin/teams/...` selects Sync status, `/admin/salesforce/bulk` and `/admin/event-types/...` Lead routing, `/bookings/<id>` Bookings). From 1024 px it is a 256 px column; below, **Open menu** in the top bar opens it as a modal `<dialog>` ("Menu", `MobileNav.tsx`) that takes focus, keeps Tab inside, closes on Esc, on **Close menu** and on navigation, and returns focus to the button.
- **Account menu** (`AccountMenu.tsx`, built on `Menu` in `src/components/ui/Menu.tsx`): name and email, View my booking page (`<APP_BASE_URL>/<slug>`, new tab), API keys and apps (`/settings/integrations`, admins only through `canUseIntegrations()`), Sign out (POST `/api/auth/logout`).
- **Top bar** (`TopBar.tsx`): the breadcrumb (`breadcrumb()`, for example "Admin / People / Users"), the quick search button and Copy my link (`CopyMyLink.tsx`).
- **Quick search** (`CommandDialog.tsx`): Ctrl+K or Cmd+K anywhere in the internal app, or the search button. A combobox over a listbox grouped as Go to (`navLinks()`, matched on label and headings), People (admins only, up to 5; opens `/admin/users?q=<email>`) and Booking pages (up to 8; Enter opens `/event-types/<id>`, Shift+Enter or "Copy link" copies the public URL). Up and Down move, Esc closes and returns focus. The dialog asks the server 200 ms after typing stops and ignores stale responses.
- **`GET /api/search?q=`** (`src/app/api/search/route.ts`, `src/server/search.ts`): signed-in users only (401 otherwise); `q` trimmed and 2 to 100 characters, otherwise an empty result; LIKE wildcards escaped; runs in `withSessionUser()`, so RLS applies and Sign in as returns the person's results; people only with `users.manage`; booking pages by `bookingPagesVisibleTo()`, the Booking pages list rule; returns only ids, names, emails (people), public paths, team names, role and active state; `Cache-Control: no-store`.
- **Menus** (`Menu`): a button with `aria-haspopup="menu"` and `aria-expanded`; arrow keys move, Home and End jump, Esc closes and returns focus, a click outside closes. The panel stays mounted while closed, so server action items keep their pending state and toasts; their results appear as toasts.
```

5. In "## Users: deactivate and reactivate", replace `**Deactivate** opens a confirmation` with `**More actions > Deactivate…** opens a confirmation`, and replace `and the last active admin has neither button.` with:

```
and the last active admin's row has neither action nor role changes. Role filter chips (All, Agents, Managers, Admins, Needs attention; `?role=`, `src/lib/users-filter.ts`) show counts and combine with the search; Needs attention lists active users whose Outlook connection is not healthy and inactive users who still host upcoming bookings. Each row has one visible action (Sign in as, or Reactivate) and a More actions menu (Add time off, Make agent, manager or admin, Deactivate…).
```

6. In "## End-to-end smoke tests", replace `the admin follows the link (desktop and mobile), creates a key and revokes it.` with `the admin opens API keys and apps from the account menu (desktop and mobile), creates a key and revokes it.` and append this paragraph after the paragraph that starts "The interaction tests change data":

```markdown
`tests/e2e/shell.internal.spec.ts` checks the sidebar for an agent, a manager (a session added through `E2E_INTERNAL_DATABASE_URL`) and an admin, `aria-current` on the current page and on pages below an item, the account menu with the keyboard, the breadcrumb, Copy my link (clipboard), quick search (Ctrl+K, arrow keys, Enter, Shift+Enter, Esc restoring focus, people for admins only) and the mobile drawer (focus moves in and stays in, Esc and navigation close it). `tests/e2e/users.internal.spec.ts` checks Admin > Users: the role chips with counts and search, one visible action per row, the More actions menu with the keyboard, a role change and back, Add time off, and Reactivate then Deactivate… with its confirmation; it undoes its changes. Shared helpers are in `tests/e2e/internal-helpers.ts`; the internal Playwright config runs every `*internal.spec.ts` file in name order.
```

- [ ] **Step 3: The other docs**

1. `docs/audit-log.md`: replace `items in the admin navigation` with `items in the sidebar's Admin group`.
2. `docs/api-and-mcp.md`: replace every `**Settings > Integrations**` (bold; three places today) with `**Settings > Integrations** (account menu > API keys and apps)`.
3. `docs/runbook.md`: replace `**Admin > Users > Deactivate**` with `**Admin > Users > More actions > Deactivate…**`.

- [ ] **Step 4: Check for stale wording**

```bash
grep -rn "Integrations link\|top navigation\|tab bar\|Main mobile\|Admin > Home page\b\|Users > Deactivate\*\*" README.md docs --include=*.md | grep -v "docs/superpowers/"
```

Expected: no output.

- [ ] **Step 5: Commit**

```bash
git add README.md docs/internal-ui.md docs/audit-log.md docs/api-and-mcp.md docs/runbook.md
git commit -m "Document the sidebar, quick search, account menu and the new Users page

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv"
```

### Task I3: Full suites

- [ ] **Step 1: Unit, types, lint**

Run: `pnpm test:unit && pnpm typecheck && pnpm lint`
Expected: pass.

- [ ] **Step 2: Integration**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_ui_int_it pnpm test:integration`
Expected: pass, including `search-route.test.ts` and `users-role-action.test.ts`.

- [ ] **Step 3: Internal e2e (both projects)**

Build the scripts with `LABEL=integrate`, `WT=/home/user/btcbookings/.claude/worktrees/ui-refresh`, `PORT=3854`, `DB=btc_ui_int_e2e`; recreate the database; start the dev server; run `$S/ui-build/integrate/e2e.sh 2>&1 | tee $S/ui-build/integrate/e2e-internal.log`.
Expected: every test in `internal.spec.ts`, `shell.internal.spec.ts` and `users.internal.spec.ts` passes in the desktop project, and every `@mobile` test passes in the mobile project. Fix failures on `ui-refresh` (TDD: reproduce with `-g`, fix, rerun the file, then the whole suite on a fresh database) and commit each fix.

- [ ] **Step 4: Public e2e**

Run: `E2E_PORT=3855 E2E_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_ui_int_pub CHROMIUM_PATH=/usr/bin/google-chrome PLAYWRIGHT_CHROMIUM_PATH=/usr/bin/google-chrome pnpm test:e2e`
Expected: pass (public pages are out of scope and must be unchanged).

- [ ] **Step 5: Build**

Run: `pnpm build`
Expected: success.

### Task I4: Screenshots for review

- [ ] **Step 1: Take them**

Copy `$S/ui-build/shell/shots.cjs` to `$S/ui-build/integrate/shots.cjs` (the script is in Task SH3). Recreate `btc_ui_int_e2e`, add the manager session (same `psql` line as SH3 with `$DB`), then:

```bash
mkdir -p $S/ui-build/integrate/review
node $S/ui-build/integrate/shots.cjs http://localhost:3854 $S/ui-build/integrate/review manager-shots-token
```

- [ ] **Step 2: Review them**

Open every PNG in `$S/ui-build/integrate/review` with the Read tool. Check against the spec and the mockups' layout: sidebar items per role, the selected style, the Admin groups, the account menu, the breadcrumb, quick search, the drawer at 390 px, no horizontal scroll at 390 px, the Users page (chips, avatars, badges, status dots, one action plus "…"). Text contrast must look like the rest of the app (no pale grey text on white). Fix and commit anything that does not match, then retake the affected screenshots.

- [ ] **Step 3: Tear down**

Stop the dev server (`pkill -f "next dev -p 3854"`); drop `btc_ui_int_e2e`, `btc_ui_int_pub` and `btc_ui_int_it`.

### Task I5: Booking pages (only after the launch-permissions branch is merged)

The spec says this part follows the launch-permissions merge, because that branch changes `src/app/(app)/event-types/page.tsx`. Run this task only when `ui-refresh` contains `lp-pages` with its work:

```bash
git merge-base --is-ancestor lp-pages HEAD && [ "$(git rev-list --count 1958095..lp-pages)" -gt 0 ] && echo READY || echo "NOT YET"
```

If it prints `NOT YET`, skip this task, and report "Booking pages cards, title rename and search visibility check are pending the launch-permissions merge (plan Task I5)". If it prints `READY`, continue.

**Files:**
- Create: `src/components/app/BookingPageCard.tsx`, `tests/e2e/booking-pages.internal.spec.ts`
- Modify: `src/components/app/CopyButton.tsx` (`srSuffix`), `src/app/(app)/event-types/page.tsx`, `src/app/(app)/event-types/new/page.tsx`, `src/app/(app)/event-types/[id]/page.tsx`, `src/server/search.ts`, `tests/integration/search-route.test.ts`

- [ ] **Step 1: Read what the launch-permissions branch did**

Read the merged `src/app/(app)/event-types/page.tsx` and any helper it imports for the list (for example under `src/server/`). Write down: (a) the SQL condition that decides which pages each role sees on the list; (b) the condition that decides who sees the manage actions (new, edit, delete). Read its tests (`git show --stat lp-pages`).

- [ ] **Step 2: One visibility rule for the list and for search**

Make the list and quick search use the same condition, in one place:
- If (a) is already a helper (for example `pagesVisibleTo(tx, viewer)`), change `bookingPagesVisibleTo` in `src/server/search.ts` to return that helper's condition (keep the `et` alias; adapt the alias in one of them if they differ), and keep the "every page" exception only if the list has it.
- If (a) is inline SQL in the page, move it into `bookingPagesVisibleTo` (exported from `src/server/search.ts`), and make the page call `bookingPagesVisibleTo(tx, user)` in its `where`.

Review fixes (2026-12-04) already made `bookingPagesVisibleTo()` the pre-merge list's rule (owner, or `app.is_team_admin(et.team_id)`), and `tests/integration/search-route.test.ts` renders the real list page and checks that every search result is on it. After the merge the list is broader (managers see every page; agents also see the pages of teams where they are an active member), so search is a subset until this step widens it. Do not bring back a hosting clause: paused or pending hosts must not get a team's pages. Booking page results already open the list for everyone but admins (`bookingPageHref()` in `src/lib/search.ts`), matching `requirePageAdmin()`; keep that. Also pass `stickyActions` to the Team members table in `src/app/(app)/teams/[id]/page.tsx`, which still overflows at 1280 px (row actions hidden).

Then update the expectations in `tests/integration/search-route.test.ts` to the merged rule (the fixture's comments say who owns, hosts, is a member of, or admins each team), and run `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_ui_int_it npx vitest run --project integration tests/integration/search-route.test.ts` plus lp-pages' own integration tests. Expected: PASS.

- [ ] **Step 3: Write the failing e2e test**

Create `tests/e2e/booking-pages.internal.spec.ts`:

```ts
import { expect, test } from "./fixtures";
import { ADMIN, APP_BASE, USER, go, signIn } from "./internal-helpers";

/** Booking pages: the title, and cards with Copy link and View page for people who cannot change pages. */
test.skip(!USER || !ADMIN, "E2E_USER_TOKEN and E2E_ADMIN_TOKEN are required");

test("an agent sees their booking pages as cards they can copy and open", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await signIn(page, USER!);
  await go(page, "/event-types");
  await expect(page.getByRole("heading", { level: 1, name: "Booking pages" })).toBeVisible();
  const card = page.getByRole("article", { name: "Intro call" });
  await expect(card.getByText("Personal", { exact: true })).toBeVisible();
  await expect(card.getByText(`${APP_BASE.replace(/^https?:\/\//, "")}/ana-lopez/intro-call`)).toBeVisible();
  await expect(card.getByRole("link", { name: /View page/ })).toHaveAttribute("href", `${APP_BASE}/ana-lopez/intro-call`);
  await card.getByRole("button", { name: "Copy link for Intro call" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${APP_BASE}/ana-lopez/intro-call`);
});

test("an admin keeps the page management view", async ({ page }) => {
  await signIn(page, ADMIN!);
  await go(page, "/event-types");
  await expect(page.getByRole("heading", { level: 1, name: "Booking pages" })).toBeVisible();
  await expect(page.getByRole("article", { name: "Intro call" }).getByRole("link", { name: /View page/ })).toHaveCount(0);
});
```

If the launch-permissions branch changed which pages Ana sees, adjust the page names to that rule (Ana owns "Intro call" in the seed). Run it: `$S/ui-build/integrate/e2e.sh --project desktop tests/e2e/booking-pages.internal.spec.ts`. Expected: FAIL (title "Event types", no cards).

- [ ] **Step 4: Add the card and the CopyButton name suffix**

In `src/components/app/CopyButton.tsx`, add the prop `srSuffix?: string` (with the doc comment `/** Visually hidden text after the label, so several copy buttons on a page have distinct names. */`) to the props type and the destructuring, and render `{srSuffix ? <span className="sr-only">{srSuffix}</span> : null}` right after the label expression.

Create `src/components/app/BookingPageCard.tsx`:

```tsx
import { Badge } from "@/components/ui/Badge";
import { buttonClass } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { CopyButton } from "@/components/app/CopyButton";
import { formatMinutes, LOCATION_LABELS } from "@/lib/format";

export type BookingPageCardData = {
  id: string;
  name: string;
  /** Team name, or null for a personal page. */
  teamName: string | null;
  durations: number[];
  locationType: string;
  /** `${APP_BASE_URL}${publicPath}`. */
  publicUrl: string;
};

/**
 * A booking page for someone who can view and share it but not change it: the name, the team or
 * "Personal", durations and location, the public link, Copy link and View page.
 */
export function BookingPageCard({ page }: { page: BookingPageCardData }) {
  const headingId = `booking-page-${page.id}`;
  return (
    <Card as="article" aria-labelledby={headingId} className="flex flex-col gap-3 p-5">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={headingId} className="text-lg font-semibold">
          {page.name}
        </h3>
        <Badge tone={page.teamName ? "primary" : "neutral"}>{page.teamName ? `Team: ${page.teamName}` : "Personal"}</Badge>
      </div>
      <p className="text-sm text-ink">
        {page.durations.map(formatMinutes).join(" / ")} · {LOCATION_LABELS[page.locationType] ?? page.locationType}
      </p>
      <p className="truncate font-mono text-xs text-primary">{page.publicUrl.replace(/^https?:\/\//, "")}</p>
      <div className="flex flex-wrap gap-2">
        <CopyButton text={page.publicUrl} label="Copy link" variant="primary" size="sm" srSuffix={` for ${page.name}`} />
        <a href={page.publicUrl} target="_blank" rel="noopener" className={buttonClass("ghost", "sm")}>
          View page<span className="sr-only"> {page.name} (opens in a new tab)</span>
        </a>
      </div>
    </Card>
  );
}
```

- [ ] **Step 5: Use it, and rename the pages**

In `src/app/(app)/event-types/page.tsx`: for viewers who do not get the manage actions (condition (b) from Step 1 is false), render the visible pages as `<ul className="grid grid-cols-1 gap-4 md:grid-cols-2">` of `<li><BookingPageCard page={...} /></li>`, with `publicUrl = env().APP_BASE_URL + publicPath` (the same public path the page already computes: `/${owner slug}/${slug}` or `/t/${team slug}/${slug}`), `teamName` the team's name or null, `durations` and `locationType` from the row. Keep the existing management view unchanged for everyone else. Description for the card view: "The pages you host. Copy a link to share it. An admin changes page settings."

Rename the user-facing words in `src/app/(app)/event-types/**`: run `grep -rn "Event types\|event types\|Event type\b" "src/app/(app)/event-types"` and change titles, headings and breadcrumb labels: `metadata.title` "Event types" to "Booking pages", the `PageHeader` title "Event types" to "Booking pages", "Your event types" to "Your booking pages", and every breadcrumb `{ href: "/event-types", label: "Event types" }` to `label: "Booking pages"`. Leave code identifiers, routes (`/event-types`) and audit action names alone.

- [ ] **Step 6: Run the tests**

Run `pnpm typecheck && pnpm lint`, the new spec, then the whole internal suite on a fresh database and the public suite.
Expected: all pass.

- [ ] **Step 7: Commit**

```bash
git add src/components/app/BookingPageCard.tsx src/components/app/CopyButton.tsx "src/app/(app)/event-types" src/server/search.ts \
  tests/integration/search-route.test.ts tests/e2e/booking-pages.internal.spec.ts
git commit -m "Name the list Booking pages and show view-only pages as cards

People who can only view and copy pages see cards with the team or
Personal, duration and location, the public link, Copy link and View page.
Quick search and the list now share one visibility rule.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv"
```

Update `docs/internal-ui.md` (routes table row for `/event-types`: "Booking pages: cards with Copy link and View page for people who cannot change pages; the editor for those who can") and commit it with the same trailer lines.

### Task I6: Report and hand-off

- [ ] **Step 1: Final state**

```bash
git log --oneline 6a484e3..HEAD
git status --short   # expected: empty
```

- [ ] **Step 2: Jira text for manual entry**

MCP tools are not used in this workflow, so Jira cannot be updated from here. Put this text in the final report for the orchestrator to enter (fill in the commit and the test counts):

```
Summary: UI refresh of the internal app (sidebar navigation, quick search, Admin > Users)
Status: Built and tested on branch ui-refresh (head <commit>); not deployed.
Changes:
- Left sidebar replaces the top navigation and the admin tab bar; items per role from src/lib/nav.ts (permissions unchanged).
- Top bar with breadcrumb, Ctrl+K quick search (GET /api/search, RLS, no-store) and Copy my link.
- Account menu: View my booking page, API keys and apps (admins), Sign out.
- New shared components: Menu, Avatar, StatusDot, FilterChips, icon set; refreshed Card, Table, Badge, PageHeader; new tokens.
- Admin > Users: role filter chips with counts, one visible action per row, More actions menu (time off, role changes, Deactivate…).
- Booking pages cards and title rename: <done in I5 | pending the launch-permissions merge>.
Files: src/lib/nav.ts, src/lib/users-filter.ts, src/lib/search.ts, src/server/search.ts, src/app/api/search/route.ts, src/components/app/{AppShell,Sidebar,AccountMenu,TopBar,MobileNav,CopyMyLink,CommandDialog}.tsx, src/components/ui/{Menu,Avatar,StatusDot,FilterChips,icons}.tsx, src/app/(app)/layout.tsx, src/app/(app)/admin/(admin-only)/users/*, README.md, docs/internal-ui.md.
Testing: unit <n> passed; integration <n> passed; internal e2e <n> passed (desktop and mobile); public e2e <n> passed; typecheck, lint and build pass; screenshots at 1280 and 390 px for admin, manager and agent in scratchpad/ui-build/integrate/review.
No migrations, no environment variables.
```

- [ ] **Step 3: Report**

Report: the head commit of `ui-refresh`, every suite's result, the screenshot folder, whether Task I5 ran, and anything left open. Confirm that all dev servers are stopped and the group databases dropped.

---

## Spec coverage (self-review)

| Spec requirement | Where |
|---|---|
| Sidebar 256 px at `lg`, top bar 64 px, drawer below 1024 px with focus in, Esc, close button, focus return, inert page, closes on navigation | SH1 (`AppShell`, `Sidebar`), SH2 (`MobileNav`, `TopBar`, `AppShell`), e2e "menu drawer @mobile", "navigation drawer @mobile" |
| Sign in as banner, tab watcher and reconnect banner keep their behaviour, above the page content; skip link to `#main` | SH1 layout (`banner` above the top bar, `notice` below it, `<main id="main">`); existing Sign in as e2e tests |
| Footer removed; sidebar shows the product name | SH1 layout and `Sidebar` |
| Sidebar items, paths, order, "My teams", Admin link and four groups, managers' plain "Admin" group, agents none | N1 (`navFor`, unit tests per role), SH1 e2e "sidebar" |
| Icons (stroke SVG, `aria-hidden`), 40 px or taller items, hover tint, `aria-current` and selected style | K2 (`Icon`), SH1 (`SidebarLink`), e2e "marks the current page" |
| Longest prefix match; `/admin` only on itself; parents for pages without items | N2 (`activeItem`, unit tests), SH1 e2e |
| Account menu: name, email, View my booking page (new tab), API keys and apps (admins, `canUseIntegrations()`), Sign out (POST) | N1 (`nav.account`), SH1 (`AccountMenu`), e2e "account menu" |
| AdminNav removed; admin layout keeps its check | SH1 Step 6 |
| Breadcrumb from the nav data; pages outside show their item | N2 (`breadcrumb`), SH2 (`TopBar`), e2e "top bar" |
| Search button with "Ctrl K" hint; Copy my link with copy feedback | SH2 (`TopBar`, `CopyMyLink`, `CopyButton`), e2e "Copy my link" |
| `src/lib/nav.ts`: `navFor`, `activeItem`, `breadcrumb`, unit tested for every role | N1, N2 |
| Quick search: Ctrl+K / Cmd+K and the button, combobox and grouped listbox, Up/Down, Enter, Esc with focus return, not on public pages | Q3 (`CommandDialog`), SH2 (`AppShell` wiring only inside the (app) layout), e2e "quick search" |
| Results: Go to; People (admins, 5, opens `/admin/users?q=<email>`); Booking pages (8, `/event-types/<id>`, Copy link) | Q1, Q2, Q3; e2e "an admin finds a person", "Shift+Enter copies" |
| `/api/search`: Zod 2 to 100 trimmed, LIKE escaping, `withSessionUser`, Sign in as, people only for `users.manage`, list visibility, minimal fields, `no-store`, 200 ms debounce, stale ignored | Q1, Q2 (integration tests for each), Q3 |
| Menu, Avatar, StatusDot, FilterChips, CommandDialog | K5, K3, K4, Q3 |
| Card, Table, Badge, PageHeader refreshed with the same props; tokens in `globals.css` and `brand.ts` together | K6, K1 (`brand-tokens` test) |
| Admin > Users: chips with counts via `?role=`, Needs attention definition, avatar, badges, StatusDot, upcoming, last sign-in, one visible action, More actions (Add time off, role changes hidden for the current role and for the last admin, Deactivate… opening the existing dialog), one-sentence description, search combined with chips | N3 (`users-filter`), U2 (page, `UserRowActions`, `DeactivateUser`, `Dialog`), e2e `users.internal.spec.ts` |
| Booking pages title and nav label; cards for view-only people; after the launch-permissions merge | N1 (nav label), I5 |
| Existing e2e using `navigation "Main"` keep passing | SH1 Step 1 (only menu and Integrations tests change), I3 |
| Typecheck, lint, unit, integration, internal and public e2e, build | each group's verification task; I3 |
| Screenshots at 1280 and 390 px for admin, manager and agent | SH3, I4 |
| Docs (README, internal UI, others describing navigation) | I2 |
| Not in scope: public pages, emails, dashboard content, availability forms, dark theme, error count, booking search, Sign in as from search | Not built; quick search has no Bookings group and no Sign in as |
