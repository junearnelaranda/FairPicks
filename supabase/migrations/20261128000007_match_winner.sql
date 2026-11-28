-- FairPicks — 7: record who won each match.
--
-- "End Match" now asks who won. The answer is optional ('A', 'B' or no result)
-- and is stored on the match. Each player's wins and losses are counted from
-- the finished matches they played in, so undo and reset stay consistent
-- without separate counters.
--
-- end_match keeps working when called without a winner (older clients).

alter table public.matches
  add column if not exists winner text check (winner in ('A', 'B'));

alter table public.matches drop constraint if exists matches_winner_finished_check;
alter table public.matches add constraint matches_winner_finished_check
  check (winner is null or status = 'finished');

-- "End Match & Announce Next" — one transaction:
--   finish match (with optional winner) → stats/court time → rotate → re-fill court.
-- Idempotent: calling it again for a finished match changes nothing.
drop function if exists public.end_match(uuid);
create or replace function public.end_match(p_match uuid, p_winner text default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_match    public.matches;
  v_session  public.club_sessions;
  v_now      timestamptz := now();
  v_duration int;
  v_snapshot jsonb;
  v_base     bigint;
  v_next     jsonb;
  v_open     public.matches;
begin
  if p_winner is not null and p_winner not in ('A', 'B') then
    raise exception 'Unknown winner.';
  end if;
  v_match := public.fp_lock_match(p_match);
  select * into v_session from public.club_sessions where id = v_match.session_id;

  if v_match.status = 'finished' then
    select * into v_open from public.matches
     where session_id = v_match.session_id and court = v_match.court
       and status in ('selected', 'active');
    return public.fp_reply(v_match.session_id, jsonb_build_object(
      'status', 'already_ended',
      'ended_match_id', v_match.id,
      'court', v_match.court,
      'winner', v_match.winner,
      'next_match_id', v_open.id,
      'needed', 0));
  end if;
  if v_match.status <> 'active' then
    raise exception 'This match has not started yet.';
  end if;

  v_duration := greatest(0, floor(extract(epoch from (v_now - v_match.started_at)))::int);

  select jsonb_agg(jsonb_build_object(
           'id', sp.id,
           'queue_position', sp.queue_position,
           'matches_played', sp.matches_played,
           'court_seconds', sp.court_seconds,
           'status', sp.status))
    into v_snapshot
    from public.match_players mp
    join public.session_players sp on sp.id = mp.session_player_id
   where mp.match_id = p_match;

  update public.matches
     set status = 'finished',
         ended_at = v_now,
         duration_seconds = v_duration,
         undo_snapshot = v_snapshot,
         winner = p_winner
   where id = p_match;

  v_base := public.fp_next_position(v_match.session_id) - 1;
  update public.session_players sp
     set queue_position = v_base + r.rn,
         matches_played = sp.matches_played + 1,
         court_seconds  = sp.court_seconds + v_duration
    from (
      select sp2.id, row_number() over (order by sp2.queue_position) as rn
        from public.match_players mp
        join public.session_players sp2 on sp2.id = mp.session_player_id
       where mp.match_id = p_match
    ) r
   where sp.id = r.id;

  if v_match.court <= v_session.court_count then
    v_next := public.fp_select_next(v_match.session_id, 'auto', v_match.court);
  else
    v_next := jsonb_build_object('match_id', null, 'needed', 0);
  end if;
  perform public.fp_touch(v_match.session_id);

  return public.fp_reply(v_match.session_id, jsonb_build_object(
    'status', 'ended',
    'ended_match_id', p_match,
    'court', v_match.court,
    'winner', p_winner,
    'duration_seconds', v_duration,
    'next_match_id', v_next->'match_id',
    'needed', v_next->'needed'));
end $$;

-- Undo also clears the recorded winner (the match is back in play).
create or replace function public.undo_last_match(p_session uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_id    uuid;
  v_match public.matches;
begin
  perform public.fp_lock_session(p_session);
  v_id := public.fp_undoable_match(p_session);
  if v_id is null then
    if exists (select 1 from public.matches where session_id = p_session and status = 'finished') then
      raise exception 'Undo is only available before the next match starts on that court.';
    end if;
    raise exception 'There is no finished match to undo.';
  end if;
  select * into v_match from public.matches where id = v_id;
  if v_match.undo_snapshot is null then
    raise exception 'There is no finished match to undo.';
  end if;

  delete from public.matches
   where session_id = p_session and court = v_match.court and status = 'selected';

  update public.session_players sp
     set queue_position = (s->>'queue_position')::bigint,
         matches_played = (s->>'matches_played')::int,
         court_seconds  = (s->>'court_seconds')::int,
         status         = s->>'status'
    from jsonb_array_elements(v_match.undo_snapshot) s
   where sp.id = (s->>'id')::uuid;

  update public.matches
     set status = 'active', ended_at = null, duration_seconds = null,
         undo_snapshot = null, winner = null
   where id = v_match.id;

  perform public.fp_touch(p_session);
  return public.fp_reply(p_session, jsonb_build_object(
    'reopened_match_id', v_match.id, 'court', v_match.court));
end $$;

-- Change the recorded result of a finished match (fixing a wrong tap).
-- p_winner: 'A', 'B' or null for no result. Queue and stats are not touched.
create or replace function public.set_match_winner(p_match uuid, p_winner text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_match public.matches;
begin
  if p_winner is not null and p_winner not in ('A', 'B') then
    raise exception 'Unknown winner.';
  end if;
  v_match := public.fp_lock_match(p_match);
  if v_match.status <> 'finished' then
    raise exception 'The winner can only be set after the match ends.';
  end if;
  update public.matches set winner = p_winner where id = p_match;
  perform public.fp_touch(v_match.session_id);
  return public.fp_reply(v_match.session_id);
end $$;

revoke execute on function
  public.end_match(uuid, text),
  public.set_match_winner(uuid, text)
from public, anon;

grant execute on function
  public.end_match(uuid, text),
  public.set_match_winner(uuid, text)
to authenticated;
