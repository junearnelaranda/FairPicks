-- FairPicks — 8: reorder the waiting line at any time (drag and drop).
--
-- The organizer can change the order of players who are WAITING (active and
-- not previewed or playing on any court) whenever they like. Players on court,
-- in a preview, or paused are not touched.
--
-- The waiting players swap among their own existing queue positions, so their
-- place relative to everyone else (on court, paused) does not shift.

create or replace function public.reorder_waiting(p_session uuid, p_ordered uuid[])
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_waiting uuid[];
begin
  perform public.fp_lock_session(p_session);

  select coalesce(array_agg(sp.id order by sp.queue_position), '{}') into v_waiting
    from public.session_players sp
   where sp.session_id = p_session
     and sp.status = 'active'
     and not public.fp_is_busy(sp.id);

  -- Must be exactly the current waiting players, each once.
  if coalesce(array_length(p_ordered, 1), 0) <> coalesce(array_length(v_waiting, 1), 0)
     or (select count(distinct x) from unnest(p_ordered) x) <> coalesce(array_length(v_waiting, 1), 0)
     or exists (select 1 from unnest(p_ordered) x where not (x = any (v_waiting))) then
    raise exception 'The line changed on another device. Showing the latest order — please try again.';
  end if;

  if p_ordered = v_waiting then
    return public.fp_reply(p_session);
  end if;

  -- Hand out the same set of positions in the new order
  -- (session_players_unique_position is deferred, so swaps are fine).
  update public.session_players sp
     set queue_position = t.pos
    from (
      select o.id, p.pos
        from unnest(p_ordered) with ordinality as o(id, ord)
        join (
          select sp2.queue_position as pos,
                 row_number() over (order by sp2.queue_position) as ord
            from public.session_players sp2
           where sp2.id = any (v_waiting)
        ) p on p.ord = o.ord
    ) t
   where sp.id = t.id;

  perform public.fp_touch(p_session);
  return public.fp_reply(p_session);
end $$;

revoke execute on function public.reorder_waiting(uuid, uuid[]) from public, anon;
grant execute on function public.reorder_waiting(uuid, uuid[]) to authenticated;
