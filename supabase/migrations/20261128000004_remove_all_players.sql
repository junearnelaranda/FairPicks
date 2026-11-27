-- FairPicks — 4: "Remove all" players in one step.
-- Removes every player who is NOT selected or on court (so the current match
-- stays intact). Soft delete, so match history and statistics are kept.

create or replace function public.remove_all_players(p_session uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_removed int;
  v_kept    int;
begin
  perform public.fp_lock_session(p_session);

  update public.session_players sp
     set status = 'removed'
   where sp.session_id = p_session
     and sp.status <> 'removed'
     and not public.fp_is_busy(sp.id);
  get diagnostics v_removed = row_count;

  select count(*) into v_kept from public.session_players
   where session_id = p_session and status <> 'removed';

  if v_removed > 0 then perform public.fp_touch(p_session); end if;
  return public.fp_reply(p_session, jsonb_build_object('removed', v_removed, 'kept_on_court', v_kept));
end $$;

revoke execute on function public.remove_all_players(uuid) from public, anon;
grant execute on function public.remove_all_players(uuid) to authenticated;
