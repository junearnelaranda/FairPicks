-- FairPicks — 1/3: tables, constraints, indexes
-- One organizer owns many sessions. Each session has one court.

-- ---------------------------------------------------------------------------
-- club_sessions: a play session run by one organizer
-- ---------------------------------------------------------------------------
create table if not exists public.club_sessions (
  id               uuid primary key default gen_random_uuid(),
  owner_id         uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name             text not null check (char_length(btrim(name)) between 1 and 60),
  upcoming_format  text not null default 'doubles' check (upcoming_format in ('singles', 'doubles')),
  scoring_default  boolean not null default false,
  -- Incremented by every state-changing function. Clients ignore snapshots
  -- older than the version they already show, so stale realtime data never
  -- overwrites newer state.
  version          bigint not null default 0,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create index if not exists club_sessions_owner_idx
  on public.club_sessions (owner_id, updated_at desc);

-- ---------------------------------------------------------------------------
-- players: people the organizer has entered (no accounts needed)
-- ---------------------------------------------------------------------------
create table if not exists public.players (
  id            uuid primary key default gen_random_uuid(),
  owner_id      uuid not null default auth.uid() references auth.users (id) on delete cascade,
  display_name  text not null check (
                  char_length(display_name) between 1 and 40
                  and display_name = btrim(display_name)
                ),
  created_at    timestamptz not null default now()
);

create index if not exists players_owner_idx on public.players (owner_id);

-- ---------------------------------------------------------------------------
-- session_players: a player's place in one session's queue + statistics
-- ---------------------------------------------------------------------------
create table if not exists public.session_players (
  id              uuid primary key default gen_random_uuid(),
  session_id      uuid not null references public.club_sessions (id) on delete cascade,
  player_id       uuid not null references public.players (id) on delete restrict,
  -- Lower = earlier in line. Rotation moves players to max + 1.
  queue_position  bigint not null,
  -- 'removed' is a soft delete so match history stays intact.
  status          text not null default 'active' check (status in ('active', 'paused', 'removed')),
  matches_played  integer not null default 0 check (matches_played >= 0),
  court_seconds   integer not null default 0 check (court_seconds >= 0),
  joined_at       timestamptz not null default now(),
  constraint session_players_unique_player unique (session_id, player_id),
  constraint session_players_unique_position unique (session_id, queue_position)
    deferrable initially deferred
);

create index if not exists session_players_queue_idx
  on public.session_players (session_id, status, queue_position);
create index if not exists session_players_player_idx
  on public.session_players (player_id);

-- ---------------------------------------------------------------------------
-- matches: 'selected' (preview) → 'active' (court reserved) → 'finished'
-- ---------------------------------------------------------------------------
create table if not exists public.matches (
  id                uuid primary key default gen_random_uuid(),
  session_id        uuid not null references public.club_sessions (id) on delete cascade,
  match_number      integer not null check (match_number > 0),
  format            text not null check (format in ('singles', 'doubles')),
  status            text not null check (status in ('selected', 'active', 'finished')),
  -- 'auto' = created by "End Match & Announce Next"; 'manual' = "Pick Next Match"
  source            text not null default 'manual' check (source in ('manual', 'auto')),
  scoring_enabled   boolean not null default false,
  score_a           integer check (score_a >= 0),
  score_b           integer check (score_b >= 0),
  created_at        timestamptz not null default now(),
  started_at        timestamptz,
  ended_at          timestamptz,
  duration_seconds  integer check (duration_seconds >= 0),
  -- Participants' queue position + stats before rotation, used by undo.
  undo_snapshot     jsonb,
  constraint matches_unique_number unique (session_id, match_number),
  constraint matches_started_check check (
    (status = 'selected' and started_at is null)
    or (status <> 'selected' and started_at is not null)
  ),
  constraint matches_finished_check check (
    status <> 'finished' or (ended_at is not null and duration_seconds is not null)
  ),
  -- Without scoring the result is empty (never an assumed 0–0).
  constraint matches_scores_check check (
    (not scoring_enabled and score_a is null and score_b is null)
    or (scoring_enabled and status = 'selected' and score_a is null and score_b is null)
    or (scoring_enabled and status <> 'selected' and score_a is not null and score_b is not null)
  )
);

-- One court: at most one previewed or active match per session at any time.
-- This is what stops two devices from creating conflicting assignments.
create unique index if not exists matches_one_open_per_session
  on public.matches (session_id)
  where status in ('selected', 'active');

create index if not exists matches_session_status_idx
  on public.matches (session_id, status, match_number desc);

-- ---------------------------------------------------------------------------
-- match_players: who played in a match and on which side
-- ---------------------------------------------------------------------------
create table if not exists public.match_players (
  match_id           uuid not null references public.matches (id) on delete cascade,
  session_id         uuid not null references public.club_sessions (id) on delete cascade,
  session_player_id  uuid not null references public.session_players (id) on delete restrict,
  team               text not null check (team in ('A', 'B')),
  slot               smallint not null check (slot in (1, 2)),
  -- Name at the time of the match (durable record; the UI shows the current name).
  player_name        text not null,
  primary key (match_id, session_player_id),
  constraint match_players_unique_slot unique (match_id, team, slot)
);

create index if not exists match_players_player_idx on public.match_players (session_player_id);
create index if not exists match_players_session_idx on public.match_players (session_id);
