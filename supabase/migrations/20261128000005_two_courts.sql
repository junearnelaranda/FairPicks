-- FairPicks — 5: up to two courts per session.
--
-- The organizer chooses 1 or 2 courts. Both courts draw from the SAME waiting
-- line, so the fairness rule is unchanged: whoever has waited longest plays on
-- the next court that opens. The singles/doubles setting applies to every court.
--
--   * matches.court says which court a match is on (1 or 2)
--   * at most one previewed or active match per court (was: per session)
--   * ending a match re-fills the court that just opened
--   * undo reopens the most recently ended match on its own court

-- ---------------------------------------------------------------------------
-- Schema
-- ---------------------------------------------------------------------------
alter table public.club_sessions
  add column if not exists court_count smallint not null default 1
    check (court_count between 1 and 2);

alter table public.matches
  add column if not exists court smallint not null default 1
    check (court between 1 and 2);

drop index if exists public.matches_one_open_per_session;
create unique index if not exists matches_one_open_per_court
  on public.matches (session_id, court)
  where status in ('selected', 'active');

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------

-- The match "Undo" would reopen, or null. It is the most recently ended match,
-- provided its court is still in use and free of an active match, and none of
-- its players have since been put into a match on another court.
create or replace function public.fp_undoable_match(p_session uuid)
returns uuid
language sql stable security definer set search_path = '' as $$
  select f.id
    from (
      select m.id, m.court
        from public.matches m
       where m.session_id = p_session and m.status = 'finished'
       order by m.ended_at desc, m.match_number desc
       limit 1
    ) f
    join public.club_sessions s on s.id = p_session and f.court <= s.court_count
   where not exists (
           select 1 from public.matches a
            where a.session_id = p_session and a.court = f.court and a.status = 'active')
     and not exists (
           select 1
             from public.match_players mp
             join public.match_players o on o.session_player_id = mp.session_player_id
             join public.matches om on om.id = o.match_id
            where mp.match_id = f.id
              and om.session_id = p_session
              and om.court <> f.court
              and om.status in ('selected', 'active'));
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
    -- One entry per court with a preview or a match in play, ordered by court.
    'open_matches', coalesce((
      select jsonb_agg(public.fp_match_json(m.id) order by m.court)
        from public.matches m
       where m.session_id = p_session and m.status in ('selected', 'active')
    ), '[]'::jsonb),
    -- Kept for older clients: the open match on the lowest-numbered court.
    'open_match', (
      select public.fp_match_json(m.id) from public.matches m
       where m.session_id = p_session and m.status in ('selected', 'active')
       order by m.court limit 1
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
    'undoable_match_id', public.fp_undoable_match(p_session)
  );
$$;

-- Picks the next eligible players and creates a 'selected' (preview) match on
-- p_court. Caller must hold the session lock and ensure that court is free.
-- Players previewed or playing on the other court are not eligible.
drop function if exists public.fp_select_next(uuid, text);
create or replace function public.fp_select_next(p_session uuid, p_source text, p_court integer)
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
                              'format', v_session.upcoming_format, 'court', p_court);
  end if;

  if v_need = 2 then
    if random() < 0.5 then v_order := array[v_ids[1], v_ids[2]];
    else v_order := array[v_ids[2], v_ids[1]]; end if;
  else
    select p.i, p.j, p.k, p.l into v_i, v_j, v_k, v_l
      from (values (1, 2, 3, 4), (1, 3, 2, 4), (1, 4, 2, 3)) as p(i, j, k, l)
     order by public.fp_teammate_count(p_session, v_ids[p.i], v_ids[p.j])
            + public.fp_teammate_count(p_session, v_ids[p.k], v_ids[p.l]),
              random()
     limit 1;
    v_order := array[v_ids[v_i], v_ids[v_j], v_ids[v_k], v_ids[v_l]];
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

  insert into public.matches (session_id, match_number, format, status, source, scoring_enabled, court)
  values (p_session, v_number, v_session.upcoming_format, 'selected', p_source,
          v_session.scoring_default, p_court)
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
                            'format', v_session.upcoming_format, 'court', p_court);
end $$;

-- ---------------------------------------------------------------------------
-- Public API
-- ---------------------------------------------------------------------------

-- Choose 1 or 2 courts. Going down to 1 drops a Court 2 preview (the line was
-- never changed by it) but refuses while a match is being played there.
create or replace function public.set_court_count(p_session uuid, p_count integer)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_session public.club_sessions;
begin
  v_session := public.fp_lock_session(p_session);
  if p_count is null or p_count not between 1 and 2 then
    raise exception 'Choose 1 or 2 courts.';
  end if;
  if v_session.court_count = p_count then
    return public.fp_reply(p_session);
  end if;
  if p_count < v_session.court_count then
    if exists (select 1 from public.matches where session_id = p_session
                and court > p_count and status = 'active') then
      raise exception 'A match is being played on Court 2. End it before switching to 1 court.';
    end if;
    delete from public.matches
     where session_id = p_session and court > p_count and status = 'selected';
  end if;
  update public.club_sessions set court_count = p_count where id = p_session;
  perform public.fp_touch(p_session);
  return public.fp_reply(p_session);
end $$;

-- Changes the UPCOMING format for every court. Pending previews are re-picked
-- in the new format, Court 1 first, so the longest-waiting players still go first.
create or replace function public.set_upcoming_format(p_session uuid, p_format text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_session  public.club_sessions;
  v_previews jsonb;
  v_one      jsonb;
  v_result   jsonb := '{}'::jsonb;
  r          record;
begin
  v_session := public.fp_lock_session(p_session);
  if p_format not in ('singles', 'doubles') then
    raise exception 'Unknown match format.';
  end if;
  if v_session.upcoming_format = p_format then
    return public.fp_reply(p_session);
  end if;
  update public.club_sessions set upcoming_format = p_format where id = p_session;

  select coalesce(jsonb_agg(jsonb_build_object('court', court, 'source', source) order by court), '[]'::jsonb)
    into v_previews
    from public.matches where session_id = p_session and status = 'selected';
  delete from public.matches where session_id = p_session and status = 'selected';

  for r in select (x->>'court')::int as court, x->>'source' as source
             from jsonb_array_elements(v_previews) x loop
    v_one := public.fp_select_next(p_session, r.source, r.court);
    if v_result = '{}'::jsonb then v_result := v_one; end if;
  end loop;

  perform public.fp_touch(p_session);
  return public.fp_reply(p_session, v_result);
end $$;

-- "Pick Next Match" for one court: creates a preview. Does NOT change the queue.
drop function if exists public.pick_next_match(uuid);
create or replace function public.pick_next_match(p_session uuid, p_court integer default 1)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_session public.club_sessions;
  v_open    public.matches;
  v_result  jsonb;
begin
  v_session := public.fp_lock_session(p_session);
  if p_court is null or p_court < 1 or p_court > v_session.court_count then
    raise exception 'This session has only % court(s).', v_session.court_count;
  end if;
  select * into v_open from public.matches
   where session_id = p_session and court = p_court and status in ('selected', 'active');
  if found then
    -- Another device got there first: return the existing state, no change.
    return public.fp_reply(p_session, jsonb_build_object(
      'match_id', v_open.id, 'needed', 0, 'already_open', true, 'court', p_court));
  end if;
  v_result := public.fp_select_next(p_session, 'manual', p_court);
  if v_result->>'match_id' is not null then
    perform public.fp_touch(p_session);
  end if;
  return public.fp_reply(p_session, v_result);
end $$;

-- "End Match & Announce Next" — one transaction:
--   finish match → update stats/court time → rotate to back → re-fill that court.
-- Idempotent: calling it again for a finished match changes nothing.
create or replace function public.end_match(p_match uuid)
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

  -- Re-fill the court that just opened (unless it is no longer in use).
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
    'duration_seconds', v_duration,
    'next_match_id', v_next->'match_id',
    'needed', v_next->'needed'));
end $$;

-- Undo the most recently ended match (see fp_undoable_match for when):
-- restores queue positions, statistics and court time, removes that court's
-- preview, and puts the match back on its court.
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
     set status = 'active', ended_at = null, duration_seconds = null, undo_snapshot = null
   where id = v_match.id;

  perform public.fp_touch(p_session);
  return public.fp_reply(p_session, jsonb_build_object(
    'reopened_match_id', v_match.id, 'court', v_match.court));
end $$;

-- ---------------------------------------------------------------------------
-- Execute permissions
-- ---------------------------------------------------------------------------
revoke execute on function
  public.fp_undoable_match(uuid),
  public.fp_select_next(uuid, text, integer)
from public, anon, authenticated;

revoke execute on function
  public.set_court_count(uuid, integer),
  public.pick_next_match(uuid, integer)
from public, anon;

grant execute on function
  public.set_court_count(uuid, integer),
  public.pick_next_match(uuid, integer)
to authenticated;
