-- FairPicks — 3/3: database functions for safe, atomic match operations
--
-- Every public function:
--   * runs as SECURITY DEFINER with an empty search_path (all names qualified)
--   * verifies the caller owns the session (auth.uid())
--   * locks the session row FOR UPDATE, so operations on one session are
--     serialized — two devices can never interleave a pick/start/end
--   * bumps club_sessions.version
--   * returns { state, result } so the client can render without a refetch
--
-- Fair-queue rules (mirrored in js/logic/queue.js and covered by tests):
--   * eligible = status 'active' and not in a selected/active match
--   * the first N eligible by queue_position are picked (N = 2 or 4)
--   * sides/teams are randomized; doubles prefer the pairing with the fewest
--     repeated teammates, without changing WHO plays
--   * after a match, participants move to the back, keeping relative order

-- ===========================================================================
-- Internal helpers (not callable by clients)
-- ===========================================================================

create or replace function public.fp_lock_session(p_session uuid)
returns public.club_sessions
language plpgsql security definer set search_path = '' as $$
declare
  v public.club_sessions;
begin
  if auth.uid() is null then
    raise exception 'Please sign in again.' using errcode = '28000';
  end if;
  select * into v from public.club_sessions
   where id = p_session and owner_id = auth.uid()
   for update;
  if not found then
    raise exception 'Session not found.' using errcode = 'P0002';
  end if;
  return v;
end $$;

create or replace function public.fp_touch(p_session uuid)
returns void
language sql security definer set search_path = '' as $$
  update public.club_sessions
     set version = version + 1, updated_at = now()
   where id = p_session;
$$;

create or replace function public.fp_next_position(p_session uuid)
returns bigint
language sql stable security definer set search_path = '' as $$
  select coalesce(max(queue_position), 0) + 1
    from public.session_players where session_id = p_session;
$$;

create or replace function public.fp_is_busy(p_session_player uuid)
returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.match_players mp
      join public.matches m on m.id = mp.match_id
     where mp.session_player_id = p_session_player
       and m.status in ('selected', 'active')
  );
$$;

create or replace function public.fp_teammate_count(p_session uuid, p_a uuid, p_b uuid)
returns integer
language sql stable security definer set search_path = '' as $$
  select count(*)::int
    from public.match_players x
    join public.match_players y
      on y.match_id = x.match_id and y.team = x.team and y.session_player_id = p_b
    join public.matches m
      on m.id = x.match_id and m.status in ('active', 'finished')
   where x.session_id = p_session and x.session_player_id = p_a;
$$;

create or replace function public.fp_match_json(p_match uuid)
returns jsonb
language sql stable security definer set search_path = '' as $$
  select to_jsonb(m) - 'undo_snapshot' || jsonb_build_object(
    'players', coalesce((
      select jsonb_agg(jsonb_build_object(
               'session_player_id', mp.session_player_id,
               'team', mp.team,
               'slot', mp.slot,
               'name', coalesce(p.display_name, mp.player_name)
             ) order by mp.team, mp.slot)
        from public.match_players mp
        join public.session_players sp on sp.id = mp.session_player_id
        left join public.players p on p.id = sp.player_id
       where mp.match_id = m.id
    ), '[]'::jsonb)
  )
  from public.matches m where m.id = p_match;
$$;

create or replace function public.fp_state(p_session uuid)
returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'server_now', now(),
    'session', (select to_jsonb(s) - 'owner_id' from public.club_sessions s where s.id = p_session),
    'players', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', sp.id,
               'player_id', sp.player_id,
               'name', p.display_name,
               'queue_position', sp.queue_position,
               'status', sp.status,
               'matches_played', sp.matches_played,
               'court_seconds', sp.court_seconds
             ) order by sp.queue_position)
        from public.session_players sp
        join public.players p on p.id = sp.player_id
       where sp.session_id = p_session and sp.status <> 'removed'
    ), '[]'::jsonb),
    'open_match', (
      select public.fp_match_json(m.id) from public.matches m
       where m.session_id = p_session and m.status in ('selected', 'active')
    ),
    'history', coalesce((
      select jsonb_agg(public.fp_match_json(m.id) order by m.match_number desc)
        from public.matches m
       where m.session_id = p_session and m.status = 'finished'
    ), '[]'::jsonb),
    'has_started', exists (
      select 1 from public.matches m
       where m.session_id = p_session and m.status in ('active', 'finished')
    ),
    'undoable_match_id', (
      select case
        when exists (select 1 from public.matches a
                      where a.session_id = p_session and a.status = 'active') then null
        else (select f.id from public.matches f
               where f.session_id = p_session and f.status = 'finished'
               order by f.match_number desc limit 1)
      end
    )
  );
$$;

create or replace function public.fp_reply(p_session uuid, p_result jsonb default '{}'::jsonb)
returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('state', public.fp_state(p_session), 'result', p_result);
$$;

-- Picks the next eligible players and creates a 'selected' (preview) match.
-- Caller must hold the session lock and ensure no open match exists.
create or replace function public.fp_select_next(p_session uuid, p_source text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_session public.club_sessions;
  v_need    int;
  v_ids     uuid[];
  v_count   int;
  v_order   uuid[];
  v_i int; v_j int; v_k int; v_l int;
  v_tmp     uuid;
  v_match   uuid;
  v_number  int;
begin
  select * into v_session from public.club_sessions where id = p_session;
  v_need := case v_session.upcoming_format when 'singles' then 2 else 4 end;

  -- First N eligible players in queue order. Never a random draw from the roster.
  select coalesce(array_agg(t.id order by t.queue_position), '{}') into v_ids
    from (
      select sp.id, sp.queue_position
        from public.session_players sp
       where sp.session_id = p_session
         and sp.status = 'active'
         and not public.fp_is_busy(sp.id)
       order by sp.queue_position
       limit v_need
    ) t;

  v_count := coalesce(array_length(v_ids, 1), 0);
  if v_count < v_need then
    return jsonb_build_object('match_id', null, 'needed', v_need - v_count,
                              'format', v_session.upcoming_format);
  end if;

  if v_need = 2 then
    -- Singles: random sides.
    if random() < 0.5 then v_order := array[v_ids[1], v_ids[2]];
    else v_order := array[v_ids[2], v_ids[1]]; end if;
  else
    -- Doubles: of the 3 possible pairings, prefer the fewest repeated teammates;
    -- break ties randomly.
    select p.i, p.j, p.k, p.l into v_i, v_j, v_k, v_l
      from (values (1, 2, 3, 4), (1, 3, 2, 4), (1, 4, 2, 3)) as p(i, j, k, l)
     order by public.fp_teammate_count(p_session, v_ids[p.i], v_ids[p.j])
            + public.fp_teammate_count(p_session, v_ids[p.k], v_ids[p.l]),
              random()
     limit 1;
    v_order := array[v_ids[v_i], v_ids[v_j], v_ids[v_k], v_ids[v_l]];
    -- Random team sides and random order within each team.
    if random() < 0.5 then
      v_order := array[v_order[3], v_order[4], v_order[1], v_order[2]];
    end if;
    if random() < 0.5 then
      v_tmp := v_order[1]; v_order[1] := v_order[2]; v_order[2] := v_tmp;
    end if;
    if random() < 0.5 then
      v_tmp := v_order[3]; v_order[3] := v_order[4]; v_order[4] := v_tmp;
    end if;
  end if;

  select coalesce(max(match_number), 0) + 1 into v_number
    from public.matches where session_id = p_session;

  insert into public.matches (session_id, match_number, format, status, source, scoring_enabled)
  values (p_session, v_number, v_session.upcoming_format, 'selected', p_source, v_session.scoring_default)
  returning id into v_match;

  insert into public.match_players (match_id, session_id, session_player_id, team, slot, player_name)
  select v_match, p_session, o.sp_id,
         case when o.ord <= v_need / 2 then 'A' else 'B' end,
         case when v_need = 2 then 1 else ((o.ord - 1) % 2) + 1 end,
         pl.display_name
    from unnest(v_order) with ordinality as o(sp_id, ord)
    join public.session_players sp on sp.id = o.sp_id
    join public.players pl on pl.id = sp.player_id;

  return jsonb_build_object('match_id', v_match, 'needed', 0,
                            'format', v_session.upcoming_format);
end $$;

-- Lock a match's session and return the match (re-read after the lock).
create or replace function public.fp_lock_match(p_match uuid)
returns public.matches
language plpgsql security definer set search_path = '' as $$
declare
  v_session uuid;
  v public.matches;
begin
  select session_id into v_session from public.matches where id = p_match;
  if v_session is null then
    raise exception 'That match no longer exists. Refreshing…' using errcode = 'P0002';
  end if;
  perform public.fp_lock_session(v_session);
  select * into v from public.matches where id = p_match;
  if not found then
    raise exception 'That match no longer exists. Refreshing…' using errcode = 'P0002';
  end if;
  return v;
end $$;

-- ===========================================================================
-- Public API (called with supabase.rpc)
-- ===========================================================================

create or replace function public.get_session_state(p_session uuid)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.club_sessions
                  where id = p_session and owner_id = auth.uid()) then
    raise exception 'Session not found.' using errcode = 'P0002';
  end if;
  return public.fp_state(p_session);
end $$;

create or replace function public.create_session(p_name text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Please sign in again.' using errcode = '28000';
  end if;
  insert into public.club_sessions (owner_id, name)
  values (auth.uid(), left(btrim(coalesce(nullif(btrim(p_name), ''), 'Open Play')), 60))
  returning id into v_id;
  return public.fp_reply(v_id, jsonb_build_object('session_id', v_id));
end $$;

create or replace function public.rename_session(p_session uuid, p_name text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform public.fp_lock_session(p_session);
  if nullif(btrim(p_name), '') is null then
    raise exception 'Session name cannot be empty.';
  end if;
  update public.club_sessions set name = left(btrim(p_name), 60) where id = p_session;
  perform public.fp_touch(p_session);
  return public.fp_reply(p_session);
end $$;

-- Adds players at the end of the queue, preserving the given order.
-- Names are trimmed (inner whitespace collapsed) and blanks ignored.
create or replace function public.add_players(p_session uuid, p_names text[])
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_name  text;
  v_pos   bigint;
  v_pid   uuid;
  v_added int := 0;
begin
  perform public.fp_lock_session(p_session);
  v_pos := public.fp_next_position(p_session);
  foreach v_name in array coalesce(p_names, '{}') loop
    v_name := btrim(regexp_replace(coalesce(v_name, ''), '\s+', ' ', 'g'));
    continue when v_name = '';
    if char_length(v_name) > 40 then
      raise exception 'Names can be at most 40 characters: "%".', left(v_name, 40) || '…';
    end if;
    insert into public.players (owner_id, display_name)
    values (auth.uid(), v_name) returning id into v_pid;
    insert into public.session_players (session_id, player_id, queue_position)
    values (p_session, v_pid, v_pos);
    v_pos := v_pos + 1;
    v_added := v_added + 1;
  end loop;
  if v_added > 0 then perform public.fp_touch(p_session); end if;
  return public.fp_reply(p_session, jsonb_build_object('added', v_added));
end $$;

create or replace function public.rename_player(p_session_player uuid, p_name text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_sp public.session_players;
  v_name text := btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g'));
begin
  select * into v_sp from public.session_players where id = p_session_player;
  if not found then raise exception 'Player not found.' using errcode = 'P0002'; end if;
  perform public.fp_lock_session(v_sp.session_id);
  if v_name = '' then raise exception 'Name cannot be empty.'; end if;
  if char_length(v_name) > 40 then raise exception 'Names can be at most 40 characters.'; end if;
  update public.players set display_name = v_name where id = v_sp.player_id;
  perform public.fp_touch(v_sp.session_id);
  return public.fp_reply(v_sp.session_id);
end $$;

create or replace function public.remove_player(p_session_player uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_sp public.session_players;
begin
  select * into v_sp from public.session_players where id = p_session_player;
  if not found then raise exception 'Player not found.' using errcode = 'P0002'; end if;
  perform public.fp_lock_session(v_sp.session_id);
  if public.fp_is_busy(p_session_player) then
    raise exception 'This player is selected or on court. Cancel the selection or end the match first.';
  end if;
  -- Soft delete keeps match history valid.
  update public.session_players set status = 'removed' where id = p_session_player;
  perform public.fp_touch(v_sp.session_id);
  return public.fp_reply(v_sp.session_id);
end $$;

-- Pause: skipped by selection. Resume: rejoins at the END of the line.
create or replace function public.set_player_paused(p_session_player uuid, p_paused boolean)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_sp public.session_players;
begin
  select * into v_sp from public.session_players where id = p_session_player;
  if not found or v_sp.status = 'removed' then
    raise exception 'Player not found.' using errcode = 'P0002';
  end if;
  perform public.fp_lock_session(v_sp.session_id);
  if p_paused then
    if public.fp_is_busy(p_session_player) then
      raise exception 'This player is selected or on court. Cancel the selection or end the match first.';
    end if;
    update public.session_players set status = 'paused' where id = p_session_player;
  elsif v_sp.status = 'paused' then
    update public.session_players
       set status = 'active', queue_position = public.fp_next_position(v_sp.session_id)
     where id = p_session_player;
  end if;
  perform public.fp_touch(v_sp.session_id);
  return public.fp_reply(v_sp.session_id);
end $$;

-- Reorder the initial queue. Only allowed before the first match starts.
create or replace function public.reorder_queue(p_session uuid, p_ordered uuid[])
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_expected int;
  v_base     bigint;
begin
  perform public.fp_lock_session(p_session);
  if exists (select 1 from public.matches where session_id = p_session
              and status in ('active', 'finished')) then
    raise exception 'The queue can only be reordered before the first match starts.';
  end if;
  if exists (select 1 from public.matches where session_id = p_session and status = 'selected') then
    raise exception 'Cancel the current selection before reordering.';
  end if;
  select count(*) into v_expected from public.session_players
   where session_id = p_session and status <> 'removed';
  if coalesce(array_length(p_ordered, 1), 0) <> v_expected
     or (select count(distinct x) from unnest(p_ordered) x) <> v_expected
     or exists (select 1 from unnest(p_ordered) x
                 where not exists (select 1 from public.session_players sp
                                    where sp.id = x and sp.session_id = p_session
                                      and sp.status <> 'removed')) then
    raise exception 'The player list changed on another device. Please try again.';
  end if;
  -- New positions above every existing one (unique constraint is deferred).
  v_base := public.fp_next_position(p_session);
  update public.session_players sp
     set queue_position = v_base + o.ord
    from unnest(p_ordered) with ordinality as o(id, ord)
   where sp.id = o.id;
  perform public.fp_touch(p_session);
  return public.fp_reply(p_session);
end $$;

-- Changes the UPCOMING format. The waiting queue and any active match are
-- untouched. A pending preview is re-selected in the new format.
create or replace function public.set_upcoming_format(p_session uuid, p_format text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_session public.club_sessions;
  v_preview public.matches;
  v_result  jsonb := '{}'::jsonb;
begin
  v_session := public.fp_lock_session(p_session);
  if p_format not in ('singles', 'doubles') then
    raise exception 'Unknown match format.';
  end if;
  if v_session.upcoming_format = p_format then
    return public.fp_reply(p_session);
  end if;
  update public.club_sessions set upcoming_format = p_format where id = p_session;
  select * into v_preview from public.matches
   where session_id = p_session and status = 'selected';
  if found then
    delete from public.matches where id = v_preview.id;
    v_result := public.fp_select_next(p_session, v_preview.source);
  end if;
  perform public.fp_touch(p_session);
  return public.fp_reply(p_session, v_result);
end $$;

-- "Pick Next Match": creates a preview. Does NOT change the queue or stats.
create or replace function public.pick_next_match(p_session uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_open   public.matches;
  v_result jsonb;
begin
  perform public.fp_lock_session(p_session);
  select * into v_open from public.matches
   where session_id = p_session and status in ('selected', 'active');
  if found then
    -- Another device got there first: return the existing state, no change.
    return public.fp_reply(p_session, jsonb_build_object(
      'match_id', v_open.id, 'needed', 0, 'already_open', true));
  end if;
  v_result := public.fp_select_next(p_session, 'manual');
  if v_result->>'match_id' is not null then
    perform public.fp_touch(p_session);
  end if;
  return public.fp_reply(p_session, v_result);
end $$;

-- "Cancel Selection": deletes the preview; the queue was never changed.
create or replace function public.cancel_selection(p_match uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_match public.matches;
begin
  v_match := public.fp_lock_match(p_match);
  if v_match.status <> 'selected' then
    raise exception 'This match has already started and cannot be cancelled.';
  end if;
  delete from public.matches where id = p_match;
  perform public.fp_touch(v_match.session_id);
  return public.fp_reply(v_match.session_id);
end $$;

-- "Start Match": reserves the court and saves the start timestamp.
create or replace function public.start_match(p_match uuid, p_scoring boolean)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_match public.matches;
begin
  v_match := public.fp_lock_match(p_match);
  if v_match.status = 'active' then
    return public.fp_reply(v_match.session_id, jsonb_build_object('already_started', true));
  end if;
  if v_match.status <> 'selected' then
    raise exception 'This match has already finished.';
  end if;
  update public.matches
     set status = 'active',
         started_at = now(),
         scoring_enabled = coalesce(p_scoring, false),
         score_a = case when coalesce(p_scoring, false) then 0 end,
         score_b = case when coalesce(p_scoring, false) then 0 end
   where id = p_match;
  update public.club_sessions
     set scoring_default = coalesce(p_scoring, false)
   where id = v_match.session_id;
  perform public.fp_touch(v_match.session_id);
  return public.fp_reply(v_match.session_id);
end $$;

-- Score +/- with a delta so taps from two devices never overwrite each other.
create or replace function public.adjust_score(p_match uuid, p_team text, p_delta integer)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_match public.matches;
begin
  v_match := public.fp_lock_match(p_match);
  if v_match.status <> 'active' or not v_match.scoring_enabled then
    raise exception 'Scoring is not active for this match.';
  end if;
  if p_team not in ('A', 'B') or p_delta not between -99 and 99 then
    raise exception 'Invalid score change.';
  end if;
  update public.matches
     set score_a = case when p_team = 'A' then least(999, greatest(0, score_a + p_delta)) else score_a end,
         score_b = case when p_team = 'B' then least(999, greatest(0, score_b + p_delta)) else score_b end
   where id = p_match;
  perform public.fp_touch(v_match.session_id);
  return public.fp_reply(v_match.session_id);
end $$;

-- "End Match & Announce Next" — one transaction:
--   finish match → update stats/court time → rotate to back → pick next preview.
-- Idempotent: calling it again for a finished match changes nothing.
create or replace function public.end_match(p_match uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_match    public.matches;
  v_now      timestamptz := now();
  v_duration int;
  v_snapshot jsonb;
  v_base     bigint;
  v_next     jsonb;
  v_open     public.matches;
begin
  v_match := public.fp_lock_match(p_match);

  if v_match.status = 'finished' then
    select * into v_open from public.matches
     where session_id = v_match.session_id and status in ('selected', 'active');
    return public.fp_reply(v_match.session_id, jsonb_build_object(
      'status', 'already_ended',
      'ended_match_id', v_match.id,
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
         undo_snapshot = v_snapshot
   where id = p_match;

  -- Back of the line, preserving the participants' relative order.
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

  v_next := public.fp_select_next(v_match.session_id, 'auto');
  perform public.fp_touch(v_match.session_id);

  return public.fp_reply(v_match.session_id, jsonb_build_object(
    'status', 'ended',
    'ended_match_id', p_match,
    'duration_seconds', v_duration,
    'next_match_id', v_next->'match_id',
    'needed', v_next->'needed'));
end $$;

-- Undo the latest finished match (only before the next match starts):
-- restores queue positions, statistics and court time, removes the preview,
-- and puts the match back on court.
create or replace function public.undo_last_match(p_session uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_match public.matches;
begin
  perform public.fp_lock_session(p_session);
  if exists (select 1 from public.matches where session_id = p_session and status = 'active') then
    raise exception 'Undo is only available before the next match starts.';
  end if;
  select * into v_match from public.matches
   where session_id = p_session and status = 'finished'
   order by match_number desc limit 1;
  if not found or v_match.undo_snapshot is null then
    raise exception 'There is no finished match to undo.';
  end if;

  delete from public.matches where session_id = p_session and status = 'selected';

  update public.session_players sp
     set queue_position = (s->>'queue_position')::bigint,
         matches_played = (s->>'matches_played')::int,
         court_seconds  = (s->>'court_seconds')::int,
         status         = s->>'status'
    from jsonb_array_elements(v_match.undo_snapshot) s
   where sp.id = (s->>'id')::uuid;

  update public.matches
     set status = 'active', ended_at = null, duration_seconds = null, undo_snapshot = null
   where id = v_match.id;

  perform public.fp_touch(p_session);
  return public.fp_reply(p_session, jsonb_build_object('reopened_match_id', v_match.id));
end $$;

-- Reset: clears matches and statistics. Optionally removes all players.
create or replace function public.reset_session(p_session uuid, p_remove_players boolean)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_player_ids uuid[];
begin
  perform public.fp_lock_session(p_session);
  delete from public.matches where session_id = p_session;
  if p_remove_players then
    select coalesce(array_agg(player_id), '{}') into v_player_ids
      from public.session_players where session_id = p_session;
    delete from public.session_players where session_id = p_session;
    delete from public.players where id = any (v_player_ids)
       and not exists (select 1 from public.session_players sp where sp.player_id = players.id);
  else
    delete from public.session_players where session_id = p_session and status = 'removed';
    update public.session_players
       set matches_played = 0, court_seconds = 0,
           status = case when status = 'paused' then 'paused' else 'active' end
     where session_id = p_session;
  end if;
  perform public.fp_touch(p_session);
  return public.fp_reply(p_session);
end $$;

-- ===========================================================================
-- Execute permissions: helpers are private, API is for signed-in users only.
-- ===========================================================================
revoke execute on function
  public.fp_lock_session(uuid),
  public.fp_touch(uuid),
  public.fp_next_position(uuid),
  public.fp_is_busy(uuid),
  public.fp_teammate_count(uuid, uuid, uuid),
  public.fp_match_json(uuid),
  public.fp_state(uuid),
  public.fp_reply(uuid, jsonb),
  public.fp_select_next(uuid, text),
  public.fp_lock_match(uuid)
from public, anon, authenticated;

revoke execute on function
  public.get_session_state(uuid),
  public.create_session(text),
  public.rename_session(uuid, text),
  public.add_players(uuid, text[]),
  public.rename_player(uuid, text),
  public.remove_player(uuid),
  public.set_player_paused(uuid, boolean),
  public.reorder_queue(uuid, uuid[]),
  public.set_upcoming_format(uuid, text),
  public.pick_next_match(uuid),
  public.cancel_selection(uuid),
  public.start_match(uuid, boolean),
  public.adjust_score(uuid, text, integer),
  public.end_match(uuid),
  public.undo_last_match(uuid),
  public.reset_session(uuid, boolean)
from public, anon;

grant execute on function
  public.get_session_state(uuid),
  public.create_session(text),
  public.rename_session(uuid, text),
  public.add_players(uuid, text[]),
  public.rename_player(uuid, text),
  public.remove_player(uuid),
  public.set_player_paused(uuid, boolean),
  public.reorder_queue(uuid, uuid[]),
  public.set_upcoming_format(uuid, text),
  public.pick_next_match(uuid),
  public.cancel_selection(uuid),
  public.start_match(uuid, boolean),
  public.adjust_score(uuid, text, integer),
  public.end_match(uuid),
  public.undo_last_match(uuid),
  public.reset_session(uuid, boolean)
to authenticated;
