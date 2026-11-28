# FairPicks  — Everyone gets a turn

FairPicks helps pickleball organizers decide who plays next on one or two courts. Players wait in one line. The first players in line play next, and after a match they go to the back of the line. Singles (1v1) and doubles (2v2) use the same line.

> Players waiting first play next. After playing, they return to the back of the line.

**Stack:** plain HTML, CSS and JavaScript (ES modules, no build step) + Supabase (Postgres, Auth, Realtime, Row Level Security).git 

---

## Setup (about 10 minutes)

### 1. Create a Supabase project
1. Sign in at [supabase.com](https://supabase.com) and click **New project**.
2. Wait for it to finish provisioning.

### 2. Create the database
Open **SQL Editor** in the Supabase dashboard. Paste in each of these files, **in order**, and click **Run** each time:

1. `supabase/migrations/20261128000001_schema.sql`: tables, constraints, indexes
2. `supabase/migrations/20261128000002_rls.sql`: Row Level Security, grants, realtime
3. `supabase/migrations/20261128000003_functions.sql`: safe match operations
4. `supabase/migrations/20261128000004_remove_all_players.sql`: the "Remove all" action
5. `supabase/migrations/20261128000005_two_courts.sql`: 1 or 2 courts per session
6. `supabase/migrations/20261128000006_pass_player.sql`: the "Pass" action
7. `supabase/migrations/20261128000007_match_winner.sql`: who won each match (win–loss record)
8. `supabase/migrations/20261128000008_reorder_waiting.sql`: drag to reorder the waiting line

*(If you use the Supabase CLI, `supabase link` then `supabase db push` runs the same files.)*

### 3. Deploy the username sign-up function
Organizers sign in with a **username and password**, with no email needed. Supabase Auth identifies accounts by email, so the Edge Function `supabase/functions/username-signup` creates each account on the server. It stores the username under an internal address `<username>@users.fairpicks.invalid` (the `.invalid` domain can never receive mail) and marks it as already confirmed, so no email is ever sent.

Deploy it with the Supabase CLI:

```powershell
supabase functions deploy username-signup
```

Or use the dashboard: **Edge Functions → Deploy a new function → Via editor**, name it `username-signup`, and paste in `index.ts`. Keep **Verify JWT** on. The function uses the service-role key that Supabase provides to Edge Functions automatically, so that key never reaches the browser.

Usernames are 3–24 characters (letters, numbers, `.`, `-`, `_`) and are not case-sensitive. Passwords need at least 8 characters. Whoever signs in is shown in the header as **Organizer: *username***.

### 4. Add your project keys
1. Copy `js/config.example.js` to `js/config.js`.
2. In **Project Settings → API**, copy the **Project URL** and the **anon / publishable** key into `js/config.js`.

The anon key is designed to be public. Row Level Security limits each organizer to their own data. **Never** put the `service_role` / secret key in any frontend file. FairPicks doesn't need it. `js/config.js` is git-ignored.

### 5. Run it
The app has to be served over http, because ES modules don't load from `file://`. Any static server works:

```powershell
python -m http.server 5173
```

Open http://localhost:5173, choose **Create an account**, pick a username and password, and tap **Try Sample Players**.

### 6. Put it online with Cloudflare Pages
FairPicks is a static site with no build step, so Cloudflare Pages can host it as-is.

**Option A: drag-and-drop (simplest)**
1. Build the upload folder. This copies only what the website needs into `dist\`:
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\build.ps1
   ```
2. In the Cloudflare dashboard, go to **Workers & Pages → Create application → Pages → Upload assets** (Direct Upload).
3. Name the project `fairpicks` and click **Create project**.
4. Drag the **`dist`** folder onto the upload area and click **Deploy site**.
5. Your app is live at `https://fairpicks.pages.dev` (or the name Cloudflare shows).

To publish changes, run the build script again, open the project, choose **Create new deployment**, and drag `dist` in again.

**Option B: deploy from GitHub on every push**
`js/config.js` is git-ignored, so a Git-connected deploy would ship without your Supabase settings. To use Git deploys, remove `js/config.js` from `.gitignore` and commit it. It contains only the public URL and anon key, which Row Level Security protects. Then connect the repository in **Workers & Pages → Create application → Pages → Connect to Git**, with **Framework preset: None**, an empty **Build command**, and **Build output directory: `/`**.

`_headers` tells Cloudflare to have browsers check for new versions of the app's files, so organizers get the newest version after each deploy without pressing Ctrl+F5. No Supabase settings need to change for the new address: sign-in uses usernames, with no email redirect links.

---

## How it works

### The flow
After signing in, the organizer picks a sport. **Pickleball** is ready. Badminton, tennis, table tennis, volleyball and basketball are shown as **Building**. Tap the FairPicks logo to come back to the sports screen.

**Add players → choose format → Pick Next Match → Start Match → (optional scoring) → End Match & Announce Next**

| State | Main button |
|---|---|
| No players | **Add Players** |
| Enough players waiting | **Pick Next Match** |
| Match preview | **Start Match** (plus Cancel Selection) |
| Match on court | **End Match & Announce Next** |

### Fair rotation rules
- The line follows the order names were entered. You can change the waiting line at any time: drag a player's number (mouse or finger), or focus it and press ↑/↓. Players on court, in a preview, or paused are not moved.
- **Pick** takes the first 2 (singles) or 4 (doubles) available players. It never draws at random from the whole roster.
- Sides and teams are randomized. In doubles, FairPicks picks the team split that repeats past teammates the least. This changes *teams*, never *who* plays.
- After a match, its players go to the back of the line in their original relative order. Winners and losers rotate the same way.
- **Pass:** on a match preview, tap **Pass** next to a player who wants to sit this one out. The next player in line takes that exact spot, and the passing player stays first in line, so they are called for the very next match. No stats change. Pass works only before **Start Match**. To sit out longer, use Pause.
- Paused players are skipped. A resumed player joins the end of the line. New players also join the end.
- A preview doesn't change the line or anyone's stats. Cancel puts everything back exactly as it was.
- Switching Singles/Doubles changes only the *next* match. The line and any match on court stay the same. If a preview is showing, it is re-picked in the new format.
- Ending a started match counts as a turn, whatever the score or duration. Court time is tracked for transparency.

### Two courts
- Choose **1 court** or **2 courts** at the top of *Players & line*. Each court gets its own card with its own Pick, Start, End and scoring.
- Both courts share **one waiting line**. Whoever has waited longest plays on the next court that opens, so the fairness rule is the same as with one court.
- Ending a match re-fills only the court that just opened. The other court keeps playing.
- Singles/Doubles applies to every court. Switching re-picks any previews, Court 1 first.
- Undo reopens the most recently ended match on its own court. It is not offered once one of its players has been picked for the other court.
- Going back to 1 court drops a Court 2 preview, but is refused while a match is being played on Court 2.

### Scoring
Choose **With Scoring** or **Without Scoring** before each match. Scores never go below zero. Without scoring, the match stores empty scores and shows "No scoring used". It is never treated as 0–0. You can end a match at any time, with no target score required.

### Winners and win–loss record
**End Match** asks *"Who won?"*. Tap the winning team, or **No result**, or **Keep playing** to go back. With scoring on, the team ahead on score is highlighted. Each player's wins and losses appear in *Participation* (W–L) and are counted from match history, so Undo and Reset keep them correct. A wrong tap can be fixed with **Change** in Match history.

### Announcements
After **End Match & Announce Next**, the next lineup appears on screen, for example *"Up next: June and Mark versus Larry and Emil."* It is read aloud if **Voice** is on (the header toggle, saved on this device). The voice plays only on the device that ended the match, and only once per lineup. Realtime updates and repeated clicks never make it speak twice. The next match's timer starts only when you press **Start Match**.

### Undo and reset
- **Undo last end** (on the court card and in history) is available until the next match starts. It puts the latest finished match back on court and restores the line, match counts and court time together.
- **Remove all** (top of the player line) clears the line in one step after a confirmation. Players in the current match or preview stay until it ends. Match history and stats are kept.
- **Reset Session…** (bottom of the page) clears history and statistics after a confirmation. You can also choose to remove all players.

---

## Reliability and security design

- **All writes go through database functions** (`supabase.rpc`). Organizers can only `SELECT` tables directly. Each function checks the caller owns the session, locks the session row (`FOR UPDATE`), does its work in one transaction, and returns the new state.
- **One match per court, no conflicts:** a partial unique index allows only one previewed or active match per court. Two devices pressing Pick or Start at the same moment can't create conflicting assignments.
- **End match is idempotent:** finishing, updating stats, rotating the line and picking the next lineup happen in one transaction. A repeated click or a retry after a dropped connection returns "already ended" and changes nothing.
- **Failure handling:** if a save fails, the match stays on screen unchanged, an error explains what happened, and **Retry** is offered. Nothing is half-saved.
- **No stale overwrites:** every change increments `club_sessions.version`. The app ignores any snapshot older than the one it is showing.
- **Realtime:** each device subscribes to its session row and refetches when the version changes. If the connection drops, a "Reconnecting…" banner appears and the app polls until realtime is back.
- **Refresh-proof timer:** elapsed time is calculated from the saved `started_at` timestamp, corrected for the device's clock offset from the server.
- **RLS:** every table has Row Level Security. Organizers can read only their own sessions, players, matches and match participants. Anonymous users have no access at all.
- `localStorage` holds only interface preferences: the voice setting, the last opened session, and which lineups this device has already announced.

### Database
| Table | Purpose |
|---|---|
| `club_sessions` | A play session: name, upcoming format, version |
| `players` | Names entered by an organizer (no player accounts) |
| `session_players` | A player's queue position, status (active/paused/removed), matches played, court time |
| `matches` | `selected` (preview) → `active` → `finished`, with format, scores, timestamps, duration |
| `match_players` | Who played in each match, on which team and slot |

Removed players are soft-deleted, so match history stays intact. Renaming a player updates their name everywhere, including history.

---

## Project structure

```
index.html                 App shell (auth, dashboard, dialog, toasts)
css/tokens.css             Design tokens: palette, type, spacing, shadows, radii, states
css/app.css                Neumorphic components and responsive layout
js/main.js                 Entry: loads config, creates the API, starts the app
js/app.js                  Controller: actions, realtime sync, retry, focus handling
js/store.js                Snapshot store with stale-version protection
js/data/api.js             Supabase client + RPC calls (the only network code)
js/logic/queue.js          Fair-queue and match rules (pure, unit tested)
js/logic/format.js         Time and number formatting
js/ui/components.js        Presentation components (HTML from state)
js/ui/{dom,icons,dialogs,voice,prefs}.js   UI helpers
supabase/migrations/       Schema, RLS, database functions
supabase/functions/username-signup/   Creates organizer accounts from a username
tests/                     Logic tests + in-memory backend for a local UI harness
```

## Running the tests

Start the static server (see step 5) and open:

- **http://localhost:5173/tests/**: unit and flow tests for fair rotation across mixed singles/doubles matches, preview/cancel, pause/resume, duplicate end-match protection, undo, teammate variety, reorder rules and players-needed counts.
- **http://localhost:5173/?harness=1**: the real UI running against an in-memory backend. No Supabase is needed, nothing is saved, and it only works on localhost. In the browser console, `fairpicksFake.failNext('end')` makes the next save fail so you can try the error and Retry path.

The in-memory backend follows the same rules as the SQL functions. It does not replace a run against a real Supabase project.

## Design

Soft glass on a warm beige page. Cards and the floating pill header are frosted, see-through cream with a bright 1px edge (`backdrop-filter`). Soft olive and pink glows sit behind them, and depth comes from gentle drop shadows. Inputs and segment tracks are clear glass wells, and the selected segment is a raised white pill. Browsers without `backdrop-filter` get solid cream surfaces, so text stays readable. The palette is beige `#EEDDC8` (base surface), raspberry pink `#C2416B` (primary actions; a soft pink tint marks selected and up-next players), olive `#6B7F3A` (playing, accents, logo rim) and dark olive `#2E3818` (text). The logo is a beige coin with an olive rim and a raised raspberry equals sign, since equal turns are the point of the app. Each status pairs its color with a label and an icon. Touch targets are at least 48px. On phones the main action stays in a bottom dock. The match reveal animation respects `prefers-reduced-motion`.
