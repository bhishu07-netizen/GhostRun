-- Security audit, 16 Dec 2026.
--
-- 1. Push subscriptions only for real browser push services. Before, any https:// address was
--    accepted, so the send-push function could be made to POST to any website on the internet.
-- 2. The host can remove a player from the lobby. Lobby codes are only 4 letters, so a stranger
--    could guess one and join; once the game starts, teammates see each other's live location.
-- 3. Tidy up function grants: the browser only uses the anon role, so signed-in (authenticated)
--    users get nothing extra, and new functions in public are no longer callable by default.

-- ------------------------------------------------------------------ 1. push endpoints
create or replace function public._push_endpoint_ok(p_endpoint text)
 returns boolean language sql immutable set search_path to 'public'
as $$
  select p_endpoint is not null and length(p_endpoint) <= 1000 and p_endpoint ~ (
    '^https://(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|'
    || '([a-z0-9-]+\.)*push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)/'
  )
$$;

delete from public.push_subs where not public._push_endpoint_ok(endpoint);
delete from public.push_outbox where not public._push_endpoint_ok(endpoint);
alter table public.push_subs add constraint push_subs_endpoint_service check (public._push_endpoint_ok(endpoint));
alter table public.push_outbox add constraint push_outbox_endpoint_service check (public._push_endpoint_ok(endpoint));

create or replace function public.save_push(p_player uuid, p_secret text, p_sub jsonb)
 returns void language plpgsql security definer set search_path to 'public', 'extensions'
as $$
declare me public.players; v_end text := p_sub->>'endpoint';
begin
  me := public._auth(p_player, p_secret);
  if not exists (select 1 from public.games where id = me.game_id and status <> 'ended') then return; end if;
  if not public._push_endpoint_ok(v_end)
     or coalesce(p_sub#>>'{keys,p256dh}', '') = '' or coalesce(p_sub#>>'{keys,auth}', '') = ''
     or length(p_sub#>>'{keys,p256dh}') > 200 or length(p_sub#>>'{keys,auth}') > 100 then
    raise exception 'That notification subscription looks wrong.';
  end if;
  insert into public.push_subs(endpoint, player_id, game_id, p256dh, auth)
  values (v_end, me.id, me.game_id, p_sub#>>'{keys,p256dh}', p_sub#>>'{keys,auth}')
  on conflict (endpoint) do update set player_id = excluded.player_id, game_id = excluded.game_id,
    p256dh = excluded.p256dh, auth = excluded.auth, created_at = now();
end $$;

-- ------------------------------------------------------------------ 2. host removes a player
create or replace function public.kick_player(p_player uuid, p_secret text, p_target uuid)
 returns void language plpgsql security definer set search_path to 'public', 'extensions'
as $$
declare me public.players; g public.games;
begin
  me := public._auth(p_player, p_secret);
  select * into g from public.games where id = me.game_id for update;
  if g.host_id <> me.id then raise exception 'Only the host can remove players.'; end if;
  if g.status <> 'lobby' then raise exception 'Players can only be removed before the game starts.'; end if;
  if p_target = me.id then raise exception 'Use Leave to leave your own game.'; end if;
  delete from public.players where id = p_target and game_id = g.id;
end $$;

-- ------------------------------------------------------------------ 3. grants
revoke all on function public._push_endpoint_ok(text) from public, anon, authenticated;
revoke all on function public.kick_player(uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.kick_player(uuid, text, uuid) to anon;

revoke execute on function public.save_push(uuid, text, jsonb), public.set_rules(uuid, text, int, int, int, boolean),
  public.set_zone(uuid, text, double precision, double precision, int), public.rematch(uuid, text)
  from public, authenticated;
grant execute on function public.save_push(uuid, text, jsonb), public.set_rules(uuid, text, int, int, int, boolean),
  public.set_zone(uuid, text, double precision, double precision, int), public.rematch(uuid, text) to anon;
revoke all on function public._remember_zone_start() from public, anon, authenticated;

-- powers (live since 15 Dec): same rule, anon only
do $$ begin
  if to_regprocedure('public.use_power(uuid, text, text, uuid, double precision, double precision)') is not null then
    revoke execute on function public.set_powers(uuid, text, boolean),
      public.use_power(uuid, text, text, uuid, double precision, double precision) from public, authenticated;
  end if;
end $$;

-- new functions in public are private until a migration grants them
alter default privileges for role postgres in schema public revoke execute on functions from public, anon, authenticated;
