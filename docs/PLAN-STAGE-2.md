# Stage 2 plan · task dependencies and the timeline

A plan only. Nothing here is built. It covers how one task can wait on another, how the build looks on a calendar, and what happens to the later tasks when one slips.

**This changes the order in [SPEC.md](SPEC.md).** There, Stage 2 is budgets and receipts, and dependencies with the timeline are Stage 3. Hank asked for a dependencies-and-timeline plan as Stage 2, so this plan swaps the two (decision D6). The swap is safe: neither stage uses anything from the other. Until the first pull request below amends the spec, "Stage 2" in SPEC.md, STAGE1.md, CLAUDE.md and the backup worker still means budgets.

**It also adds one thing the spec does not have.** The spec says "Date edits never reschedule another task." That stays true: saving a date changes one task. This plan adds a separate button, **Move following tasks**, that shows every change before making any (decision D7).

## What people get

- On a task: **Waits on**, a list of the tasks that must finish first, and **Needed by**, the tasks waiting for this one.
- In List and Board: a **Waiting** label naming what the task waits on. A waiting task cannot be started or finished.
- A third view, **Timeline**, beside List and Board.
- When a date slips into the next task: a warning, and one button that proposes new dates for the tasks behind it.

Home building only. Stay Eden operations keeps List and Board and gets no links between items.

## What Stage 1 already provides

| Already there | How this plan uses it |
| --- | --- |
| `eden.tasks` has `start_on`, `due_on`, `status`, `version` and the unique key `(workspace_id, project_id, id)` | Links point at that key, so both ends are forced into one project and one workspace by foreign keys |
| `eden_private.is_member(workspace, need_owner)` | The same check guards the new table. No new `SECURITY DEFINER` function |
| `update_task` with an expected version, and the `stale` answer (`PT409`) | A bulk move bumps each task's version, so someone with an old form open gets the conflict message they already know |
| `task_updates`, append-only, author set by the server | Holds the note explaining why a date moved |
| `predecessor_ids` in the tasks CSV, always blank today | Filled in. The column order does not change |
| `eden.task_budgets`, owner-only, with no write path | Not touched |

## Data model

One new table. No new column on `eden.tasks`: Waiting and overlap are worked out when read, so they can never be out of date.

```sql
create table eden.task_dependencies (
  workspace_id   uuid not null,
  project_id     uuid not null,
  predecessor_id uuid not null,   -- must finish first
  successor_id   uuid not null,   -- waits
  created_by     uuid not null,   -- set by the server
  created_at     timestamptz not null default now(),
  primary key (predecessor_id, successor_id),
  constraint task_dependencies_no_self check (predecessor_id <> successor_id),
  foreign key (workspace_id, project_id, predecessor_id)
    references eden.tasks (workspace_id, project_id, id),
  foreign key (workspace_id, project_id, successor_id)
    references eden.tasks (workspace_id, project_id, id)
);
alter table eden.task_dependencies enable row level security;
create index task_dependencies_successor_idx on eden.task_dependencies (successor_id);
create index task_dependencies_project_idx on eden.task_dependencies (workspace_id, project_id);
create index tasks_project_dates_idx on eden.tasks (project_id, (coalesce(start_on, due_on)), id);
```

There is one kind of link: the first task finishes, then the second starts. No "starts together" links and no built-in waiting days. A drying or inspection wait is entered as its own task.

**Words used below.** A task is *open* when it is not Done. Its *finish* is `due_on`, or `start_on` when there is no due date. Its *begin* is `start_on`, or `due_on` when there is no start. A task is *waiting* when any task it waits on is open. A link *overlaps* when the second task begins on or before the day the first, still open, finishes.

### Rules the database enforces

| Rule | How |
| --- | --- |
| No self-link, no duplicate | The check and the primary key |
| Both ends in the same project | The two foreign keys |
| Home building only | A before-insert trigger reads the workspace kind. When the caller cannot see the workspace it raises `unavailable`, never a message that says what kind it is |
| No loops of any length | The same trigger walks forward from the second task with a recursive query and refuses if it reaches the first |
| A waiting task cannot become In progress or Done | A before-update trigger on `tasks` |
| A finished task cannot be reopened once a task behind it has started or finished | The same trigger. The message names that task |
| An unfinished task cannot be added in front of one that has started or finished | The insert trigger |
| A linked task cannot be archived until its links are removed | The update trigger |
| No link changes in an archived project | The insert trigger and `remove_dependency` |

These give one useful guarantee: **every task behind an open task is still Ready.** A slip can therefore never move work that has started.

### Two people at once

Two people could each add a link that is fine alone and makes a loop together. Link and status changes in one project must therefore take turns.

The obvious way, locking the project row, does not work here. Members may not update projects, so for a Home member `select … for update` on the project returns no row and locks nothing. A local probe against the Stage 1 migrations confirmed it: one row for an owner, none for a member. A definer function would get around that, but the spec allows only three and names them.

So each such operation first takes a transaction-level advisory lock keyed on the project:

```sql
perform pg_catalog.pg_advisory_xact_lock(
  pg_catalog.hashtextextended('eden.graph|' || v_project::text, 0));
```

A member can take it (same probe). It frees itself when the request ends. The operations take it **before** touching any task row, and the triggers take it again, which costs nothing. That fixed order keeps a status change and a bulk move from blocking each other forever.

The lock must be its own statement in a `volatile` PL/pgSQL function, with every check in a later statement. Each statement then sees what the other person has just committed. A lock taken inside the same statement as the loop check would wait its turn and still read the old links.

## Who can do what

The database decides, as in Stage 1. The screen only hides buttons.

| | Home owner | Home member | Cleaning manager | Signed in, no membership | Signed out |
| --- | --- | --- | --- | --- | --- |
| See links, Waiting and Timeline of a Home project | Yes | Yes | **No** | No | No |
| Add or remove a link | Yes | Yes | **No** | No | No |
| Preview and move following tasks (D10) | Yes | Yes | **No** | No | No |
| Links on Stay Eden items | Nobody | Nobody | Nobody | Nobody | Nobody |
| Read or change money | Read only until the budget stage | **No** | **No** | No | No |

**The cleaning manager never sees Home building.** The manager has no Home membership row, so `is_member` is false for that workspace and row-level security returns zero links, tasks and projects. Every new operation starts with `project_workspace()` or `require_access()`, which answers `unavailable` in the same words whether or not the project exists.

Policies and grants on the new table:

- `SELECT`, `INSERT` and `DELETE` for `authenticated`, each `is_member(workspace_id, false)`. No update policy: a link is removed and added again.
- Column grants: select on all columns; insert on the four IDs only, so nobody can supply `created_by`.
- This is the first delete the app may make. The grant is on this table alone, and the reviewed inventory will show it.
- Nothing for `anon`. The table stays out of the `supabase_realtime` publication.

**Money stays owner-only in the database.**

- No new table, column, operation or note holds an amount, a budget vendor, a category or a payment state.
- No new operation reads `eden.task_budgets`. Its owner-only policy is unchanged, and it still has no write grant.
- `tests/db/money-guard.test.mjs` already calls every published operation as an owner and as a member with money seeded, and fails on any result key that looks like money. Its "covers every published operation" test fails until each new operation is added. Choose field names accordingly: `total`, `actual`, `estimate`, `amount` and `paid` are all refused.

## Operations

All in `eden_api`, all with the caller's own privileges, all with `search_path = ''`.

| Operation | Does |
| --- | --- |
| `add_dependency(p_successor_id, p_predecessor_id)` | Adds a link. Returns the successor's current list |
| `remove_dependency(p_successor_id, p_predecessor_id)` | Removes one. Removing a missing link succeeds, so a second tap is harmless |
| `list_timeline(p_project_id, p_from_on, p_to_on, p_filters, p_after, p_page_size)` | One row: today's date in the workspace's time zone, the count of undated tasks, one page of the tasks that touch the window, and the next cursor. The window is at most 366 days |
| `preview_date_shift(p_task_id)` | The proposed moves behind one task. Changes nothing |
| `apply_date_shift(p_task_id, p_expected_version, p_expected)` | Makes exactly the previewed moves, or none |

Changed, with the same arguments, so the Stage 1 app keeps working on the new database:

| Operation | Adds |
| --- | --- |
| `list_tasks` | `waiting`, `open_predecessor_count`, up to five `open_predecessor_titles`, `overlaps`. New filter keys `undated` and `title_contains` (the second serves the picker) |
| `get_task` | `predecessors` and `successors`, each with ID, title, status and dates |
| `export_project` | `predecessor_ids` |
| `update_task`, `set_task_archived` | Take the project lock before their update |

`list_timeline` returns one row holding a JSON page because a plain table result with no tasks could not carry the undated count.

Refusals use SQLSTATE `22023` with a readable sentence, which `src/api.js` already shows. A duplicate link must be caught and raised that way too. The raw `23505` is not in that file's list, and the person would read "Could not reach Eden HQ."

## When a task slips

### What happens on screen

1. Someone changes a due date and presses **Save**. **Only that task changes.**
2. If it now runs into a task behind it, the task shows: "Rough plumbing starts before this finishes." and a button, **Move following tasks…**
3. The button opens the proposal: each task, old dates, new dates, how many days, and who it is assigned to, so you know whom to call. Nothing has changed yet.
4. **Move 2 tasks** makes all the changes together. **Not now** leaves everything, and the overlap label stays on the later task until it is resolved.

Eden HQ tells nobody outside the app. Calling the framer is still a phone call.

### The rules

1. **Start from the saved task.** It needs a due or start date.
2. **Push only on overlap.** A following task moves only if the slipped task, or a task that has just moved, now finishes on or after the day it begins.
3. **Push only as far as needed.** Its new begin is the day after the latest finish among **all** the open, dated tasks it waits on. Spare days between tasks are used up first (D8).
4. **Keep the length.** Start and due move by the same number of days.
5. **Carry on down the chain**, in dependency order, so a task behind two others is worked out once, after both.
6. **Never pull earlier.** When a task finishes early or its date moves up, nothing is offered.
7. **Never move work that has started or finished.** The status rules above already guarantee this.
8. **An undated task stays undated and stops the chain.** The proposal says so: "Rough plumbing has no dates, so the tasks behind it were not checked."
9. **A task with one date** moves that date and stays a one-date task.
10. **Calendar days** (D9). Weekends count. The proposal marks any task that would begin or end on a weekend.
11. **Late is not a slip.** An open task past its due date shows **Late**. Nothing moves until a person enters a new date.

### Worked examples

June 2027; June 7 is a Monday. A is the slipped task. These were run through a scratch version of the rules, and they become the first tests of the real one.

| # | Situation | Proposal |
| --- | --- | --- |
| 1 | A finishes the 11th instead of the 9th. B is 14–16 | Nothing. There was room |
| 2 | A finishes the 16th. B is 14–16, C is 17–18 | B to 17–19 and C to 20–21 (weekend days, marked) |
| 3 | A finishes the 16th. B is 14–16, C is 25–26 | B to 17–19. C stays: the gap absorbs it |
| 4 | A finishes the 16th. B (14–16) also waits on Q, which is due the 20th | B to 21–23, after both |
| 5 | A finishes the 16th. B has no dates. C, behind B, is 17–18 | Nothing moves. B is named as undated, C as not checked |
| 6 | A finishes the 16th. B has only a due date, the 15th | B's due date to the 17th |
| 7 | A finishes the 9th instead of the 11th. B is 14–16 | Nothing. Tasks are never pulled earlier |
| 8 | A finishes the 16th. B (14–15) and C (14–18) wait on A. D (21–22) waits on both | B to 17–18, C to 17–21, D to 22–23. D moves one day |

### Making the move safe

- `apply_date_shift` takes the project lock, works the proposal out again and compares it with what the person saw: each task's ID, version, old dates and new dates. Any difference answers `stale`, changes nothing, and the screen shows the new proposal.
- All moves happen in one transaction, or none do.
- Each moved task gets one update in its thread, written as the person who pressed the button (D11): `Moved from Jun 14–16 to Jun 17–19 because "Frame walls" now finishes Jun 16.` The old dates are therefore on record. There is no undo button; type the old dates back in.

## The timeline screen

Address: `/p/<project>?view=timeline&from=2027-06-07`, so refresh and Back keep the week.

**Phone, 375 px.**

- Two weeks at a time. After margins, a day is about 24 px wide.
- Each task takes two lines: its name and status across the full width, then its bar underneath. Long names stay readable and the bars line up.
- The whole row is the tap target, at least 44 px high. It opens the task full screen. Back returns to the same week and scroll position.
- **‹**, **Today** and **›** move one week. No dragging, pinching or sideways scrolling to get around.
- A bar that runs past the edge ends in an arrow. A task with one date is a labeled point.
- **Unscheduled (3)** below the bars opens the list of undated tasks.
- The proposal in "When a task slips" is a full-screen list with its button at the bottom, not a table.

**Desktop.** Six weeks, names in a left column, task detail beside it. Any sideways scrolling stays inside the timeline. Opening a task highlights the ones it waits on and the ones that wait on it (D12).

**Both.** Status, Waiting, Late and overlap are words, never color alone. Each row has a full text label for screen readers: "Rough plumbing, Ready, June 14 to June 16, waits on Frame walls." Weekends are shaded.

**A trap to avoid.** The site's security header is `style-src 'self'`, and `h()` in `src/dom.js` sets attributes with `setAttribute`. A bar positioned with a `style` attribute would be blocked on the live site, and the screen tests would still pass because happy-dom does not enforce the header. Set positions through the element's `style` object (`el.style.gridColumn = …`), which the header allows. A source test should refuse `style:` passed to `h()`, and the reviewer should open a production build with the real headers.

## Migrations

Forward-only, one per database pull request. The timestamps below are placeholders. Each migration updates the reviewed inventory in the same commit (`npm run --silent inventory:print > tests/db/inventory.expected.mjs`, then read every changed line).

| Migration | Contents |
| --- | --- |
| `…_dependencies.sql` | The table, indexes, policies, grants and triggers; `add_dependency`, `remove_dependency`; `update_task` and `set_task_archived` replaced to take the lock |
| `…_dependency_reads.sql` | `list_tasks`, `get_task` and `export_project` with the new fields; `list_timeline` |
| `…_date_shift.sql` | `preview_date_shift`, `apply_date_shift` |

- Adding a result field means dropping and recreating the function, which loses its grant. Each migration grants again, and the inventory test catches a miss.
- The triggers are new and separate. Stage 1's `tasks_before_write` is not edited.
- Existing rows need no change: with no links, no new rule can refuse anything.
- **The backup needs no change.** The worker reads the table list from the database and dumps whole schemas, so the new table is included from the next run. `restore:verify` takes its list from the set.
- `scripts/lib/realtime-core.mjs` has a fixed list of tables. Add the new one, or the hosted check would silently skip it.

**Putting each one live.** Netlify publishes `main` on every merge, but migrations are applied by hand. So for every database pull request: merge it, run `eden-backup` once by hand, then `npx supabase@2 db push`, then read back `migration list`. Merge the screen pull request that needs it **only after that**.

**Undo.** For a screen: Netlify → Deploys → the previous deploy → **Publish deploy**. For the database: a new migration that fixes forward. The old screens run on the new database, so a screen rollback is always safe. After one, Waiting is still enforced but no longer shown, and the person sees only the refusal sentence.

## Pull requests, in order

Each is small enough to review in one pass and is merged before the next starts.

The time column is the coding agent's own working time: writing, plus running the tests. It rests on two measurements: writing speed, and the test chain on this machine (4½ minutes one group after another, about 2½ with the three groups side by side). It leaves out review rounds, Hank's merges and the hosted steps, which will decide the calendar. Stage 1 landed as one pull request of about 13,900 lines and needed seven rounds of fixes; the small sizes here are meant to avoid that.

| PR | Contents | Lines, tests included | Agent time | Expected review rounds | Hank |
| --- | --- | --- | --- | --- | --- |
| 1 | **Spec.** Swap the stages; add the move rules, the lock and the field names; correct CLAUDE.md and STAGE1.md | 150 | 5 min | 1 | Decides D6 to D14 first |
| 2 | **Left over from Stage 1.** Assignee picker and filter past 100 names; the repeated reads on a redirect; the two-editor test makes its own task instead of using an earlier test's | 350 | 15 min | 1 | Merge |
| 3 | **Links in the database.** First migration | 800 | 25 min | 2 | Merge, `db push` |
| 4 | **Reading them.** Second migration | 700 | 20 min | 1 to 2 | Merge, `db push` |
| 5 | **Links on screen.** Picker, Waits on, Needed by, Waiting in List and Board, CSV | 800 | 25 min | 2 | Merge |
| 6 | **Timeline** | 900 | 30 min | 2 | Merge, look at it on a phone |
| 7 | **Moving dates in the database.** Third migration | 600 | 20 min | 2 | Merge, `db push` |
| 8 | **Moving dates on screen.** The warning, the proposal, the result | 500 | 20 min | 1 to 2 | Merge |
| 9 | **Hosted check.** The Realtime table list, a Stage 2 page like [HOSTED-SETUP.md](HOSTED-SETUP.md), a two-person test | 150 | 10 min | 1 | Runs it |

About 5,000 lines and three hours of agent time, reviews excluded. The app is useful after PR 5 and again after PR 6, so it can stop at either. PRs 3 and 7 carry the most risk.

## Tests

Synthetic data only. Each rule gets a test that fails without it.

**Database** (`tests/db/dependencies.test.mjs`, `timeline.test.mjs`, `date-shift.test.mjs`)

- *Access.* An owner and a Home member can add, read and remove. The manager, a stranger and a signed-out caller each try every new operation with real Home IDs: `unavailable` or a permission error, no title or count in the text, and the same answer as for an ID that does not exist. Direct table reads return zero rows. A revoked member loses access on the next request with the same token. A closed gate denies everyone.
- *Links.* Self-link, duplicate, cross-project, cross-workspace, Stay Eden item, loops of two, three and ten tasks. A supplied `created_by` is refused.
- *Status.* Each row of the rules table, allowed and refused. A second open task in front keeps the task waiting after the first is done.
- *Money.* Every new operation joins the existing money guard as owner and as member, budgets seeded. `task_budgets` grants and policies are unchanged in the inventory.
- *Moves.* The eight examples; 300 tasks with 900 links; a preview changes nothing; a task edited between preview and apply gives `stale` and no change; a failure on the last task leaves the first untouched; one note per moved task, by the right author.
- *Paging.* The same number of requests per page at 50 tasks and at 300. The window edge includes a bar that only touches it.
- *Two sessions at once.* Two links that together make a loop: exactly one commits. A status change racing a new link. **The current test database allows one session only, so these need a real PostgreSQL 17 server** (D14).

**Screens** (`tests/web/`)

- Add and remove a link; a refused link keeps what was typed; Waiting shown in List, Board and Timeline from the page request alone.
- The slip warning, the proposal, **Not now**, a stale proposal replaced by a new one, one move per tap.
- Losing access during any of these clears the screen, as Stage 1's round 3 requires.
- The timeline at phone and desktop width; Back keeps the week; undated and one-date tasks; no `style` attribute.

**By a person, in a real browser.** 375 px and desktop on a production build with the live headers. Then on the hosted site: two people adding opposite links, the manager opening a Home timeline address ("Not available"), and `npm run realtime:check`.

**Mutation checks.** Remove the membership check, the loop check and the version comparison one at a time. Each must make a test fail.

## Left out

Dragging bars, critical path, waiting days on links, percent complete, baselines, holidays, notifications, links between projects, a timeline for Stay Eden, and anything about money.

## DECISIONS

Numbered in one list with [HOSTED-SETUP.md](HOSTED-SETUP.md), which holds D1 to D5. The plan above is written for the defaults.

| # | Choice | Default, and why | The alternative |
| --- | --- | --- | --- |
| D6 | Dependencies before budgets? | Yes, as this plan was requested. Budgets and receipts become Stage 3 | Keep the spec's order and hold this plan |
| D7 | When a task slips, do later tasks move by themselves? | No. They move when someone presses **Move following tasks** and has seen the list. A typo in one date should not move a whole build | Move them on every save |
| D8 | How far do they move? | Only as far as needed; spare days are used up first | Move everything behind by the same number of days, keeping the gaps |
| D9 | Do weekends count as working days? | Yes, calendar days, with weekend dates marked. The family may work weekends, and no holiday table is needed | Weekdays only, set per project. Adds a setting and about 150 lines to PR 7 |
| D10 | Who may move following tasks? | Anyone in Home building, since they can already edit each of those dates | Owners only |
| D11 | Write a note on each moved task? | Yes. It is the only record of the old dates | No note; quieter threads |
| D12 | Arrows between bars? | No. Opening a task highlights its links. With many links, arrows hide the bars | Arrows on desktop, about 200 more lines |
| D13 | How do the plan's existing links get in? | By hand, starting with the phase under way. The spec leaves imports out of v1 | A one-time script Hank runs from a private file, as its own small PR |
| D14 | Where do the two-sessions-at-once tests run? | In CI, on a PostgreSQL 17 server. It needs one line added to the workflow file, which only Hank can push | On the agent's machine only, with the result pasted in the PR |
