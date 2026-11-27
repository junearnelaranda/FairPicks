-- FairPicks — 2/3: Row Level Security, grants, realtime
--
-- Model: organizers may READ only their own rows. All WRITES go through the
-- security-definer functions in migration 3, which check ownership, lock the
-- session row, and keep queue + statistics + matches consistent.

alter table public.club_sessions   enable row level security;
alter table public.players         enable row level security;
alter table public.session_players enable row level security;
alter table public.matches         enable row level security;
alter table public.match_players   enable row level security;

-- Read policies ------------------------------------------------------------
drop policy if exists "Organizers read own sessions" on public.club_sessions;
create policy "Organizers read own sessions"
  on public.club_sessions for select to authenticated
  using (owner_id = (select auth.uid()));

drop policy if exists "Organizers read own players" on public.players;
create policy "Organizers read own players"
  on public.players for select to authenticated
  using (owner_id = (select auth.uid()));

drop policy if exists "Organizers read own session players" on public.session_players;
create policy "Organizers read own session players"
  on public.session_players for select to authenticated
  using (exists (
    select 1 from public.club_sessions s
    where s.id = session_players.session_id and s.owner_id = (select auth.uid())
  ));

drop policy if exists "Organizers read own matches" on public.matches;
create policy "Organizers read own matches"
  on public.matches for select to authenticated
  using (exists (
    select 1 from public.club_sessions s
    where s.id = matches.session_id and s.owner_id = (select auth.uid())
  ));

drop policy if exists "Organizers read own match players" on public.match_players;
create policy "Organizers read own match players"
  on public.match_players for select to authenticated
  using (exists (
    select 1 from public.club_sessions s
    where s.id = match_players.session_id and s.owner_id = (select auth.uid())
  ));

-- Grants -------------------------------------------------------------------
-- No anonymous access at all; signed-in organizers can only SELECT directly.
revoke all on public.club_sessions, public.players, public.session_players,
              public.matches, public.match_players from anon;
revoke insert, update, delete, truncate on public.club_sessions, public.players,
              public.session_players, public.matches, public.match_players from authenticated;
grant select on public.club_sessions, public.players, public.session_players,
              public.matches, public.match_players to authenticated;

-- Realtime -----------------------------------------------------------------
-- Every state change bumps club_sessions.version, so subscribing to this one
-- table is enough for clients to know when to refetch. RLS applies to the
-- realtime stream, so organizers only receive their own sessions.
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'club_sessions'
  ) then
    alter publication supabase_realtime add table public.club_sessions;
  end if;
end $$;
