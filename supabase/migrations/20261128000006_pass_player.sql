-- FairPicks — 6: "Pass" — a previewed player sits this match out.
--
-- Only while the match is a preview (not started). The next available player
-- in line takes the passer's exact spot (same team and slot). The passer keeps
-- their place in line, so they are still first in line for the next match.
-- Nobody's statistics change, since no one has played yet.

create or replace function public.pass_player(p_match uuid, p_session_player uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_match   public.matches;
  v_slot    public.match_players;
  v_sub     uuid;
  v_name    text;
  v_passer  text;
begin
  v_match := public.fp_lock_match(p_match);
  if v_match.status <> 'selected' then
    raise exception 'The match has started. Players can only pass before Start Match.';
  end if;

  select * into v_slot from public.match_players
   where match_id = p_match and session_player_id = p_session_player;
  if not found then
    raise exception 'That player is not in this match any more. Refreshing…';
  end if;

  -- First available player in line (active, not previewed or playing anywhere).
  select sp.id, p.display_name into v_sub, v_name
    from public.session_players sp
    join public.players p on p.id = sp.player_id
   where sp.session_id = v_match.session_id
     and sp.status = 'active'
     and not public.fp_is_busy(sp.id)
   order by sp.queue_position
   limit 1;
  if v_sub is null then
    raise exception 'No one else is waiting to take their place. Add a player or cancel the selection.';
  end if;

  select coalesce(p.display_name, v_slot.player_name) into v_passer
    from public.session_players sp join public.players p on p.id = sp.player_id
   where sp.id = p_session_player;

  update public.match_players
     set session_player_id = v_sub, player_name = v_name
   where match_id = p_match and session_player_id = p_session_player;

  perform public.fp_touch(v_match.session_id);
  return public.fp_reply(v_match.session_id, jsonb_build_object(
    'passed', v_passer, 'replacement', v_name, 'court', v_match.court));
end $$;

revoke execute on function public.pass_player(uuid, uuid) from public, anon;
grant execute on function public.pass_player(uuid, uuid) to authenticated;
