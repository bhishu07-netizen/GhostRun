-- Heartbeat: a ghost's phone beats when a hunter is close. The server works out the distance
-- and sends only a level (0 = nobody close, 1 = a hunter within 50 m, 2 = within 20 m), never a
-- distance or a position. Optional "hunter sense" (off by default, host turns it on in the lobby)
-- tells hunters only that some ghost is within 50 m.

alter table public.games add column hunter_sense boolean not null default false;

-- closeness level between this player and the nearest player of the other team, from fresh fixes only
create or replace function public._buzz(me public.players, p_other text)
 returns int language sql stable security definer set search_path to 'public'
as $$
  select coalesce(max(case when public._dist_m(lm.lat, lm.lng, lo.lat, lo.lng) <= 20 then 2
                           when public._dist_m(lm.lat, lm.lng, lo.lat, lo.lng) <= 50 then 1 else 0 end), 0)
  from public.locations lm
  join public.players o on o.game_id = me.game_id and o.team = p_other
  join public.locations lo on lo.player_id = o.id and lo.updated_at > now() - interval '60 seconds'
  where lm.player_id = me.id and lm.updated_at > now() - interval '60 seconds';
$$;
revoke all on function public._buzz(public.players, text) from public, anon, authenticated;

-- host only, lobby only
create or replace function public.set_hunter_sense(p_player uuid, p_secret text, p_on boolean)
 returns void language plpgsql security definer set search_path to 'public', 'extensions'
as $$
declare me public.players; g public.games;
begin
  me := public._auth(p_player, p_secret);
  select * into g from public.games where id = me.game_id for update;
  if g.host_id <> me.id then raise exception 'Only the host can change the rules.'; end if;
  if g.status <> 'lobby' then raise exception 'The rules are locked once the game starts.'; end if;
  update public.games set hunter_sense = coalesce(p_on, false) where id = g.id;
end $$;
revoke all on function public.set_hunter_sense(uuid, text, boolean) from public, authenticated;
grant execute on function public.set_hunter_sense(uuid, text, boolean) to anon;

create or replace function public.get_state(p_player uuid, p_secret text, p_photos_since timestamp with time zone default null)
 returns jsonb language plpgsql security definer set search_path to 'public', 'extensions'
as $function$
declare me public.players; g public.games; res jsonb;
begin
  me := public._auth(p_player, p_secret);
  perform public._tick(me.game_id);
  select * into me from public.players where id = me.id;
  select * into g from public.games where id = me.game_id;
  res := jsonb_build_object(
    'now', now(),
    'game', jsonb_build_object('id', g.id, 'code', g.code, 'mode', g.mode, 'status', g.status, 'host_id', g.host_id,
       'started_at', g.started_at, 'hunt_starts_at', g.hunt_starts_at, 'ends_at', g.ends_at, 'next_ping_at', g.next_ping_at,
       'catches', g.catches, 'ping_seq', g.ping_seq, 'winner', g.winner,
       'interval_min', case when g.mode = 'quick' or g.status = 'lobby' then null else public._interval_min(g) end,
       'zone', case when g.zone_radius_m is null then null
                    else jsonb_build_object('lat', g.zone_lat, 'lng', g.zone_lng, 'r', g.zone_radius_m) end,
       'rules', jsonb_build_object('head', g.head_start_min, 'len', g.game_len_min, 'ping', g.ping_every_min, 'shrink', g.shrink),
       'rematch_code', g.rematch_code,
       'powers_on', public._powers_on(g),
       'hunter_sense', g.hunter_sense,
       'power_events', (select coalesce(jsonb_agg(jsonb_build_object('power', u.power, 'at', u.used_at) order by u.used_at), '[]'::jsonb)
                        from public.powers_used u where u.game_id = g.id and u.used_at > now() - interval '2 minutes')),
    'my_powers', (select coalesce(jsonb_agg(u.power), '[]'::jsonb) from public.powers_used u where u.player_id = me.id),
    'me', jsonb_build_object('id', me.id, 'name', me.name, 'avatar', me.avatar, 'team', me.team, 'out_since', me.out_since),
    'players', (select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'avatar', p.avatar, 'team', p.team,
                  'caught', not p.alive, 'caught_by', p.caught_by, 'online', p.last_seen > now() - interval '45 seconds') order by p.joined_at), '[]')
                from public.players p where p.game_id = g.id),
    'teammates', (select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'lat', l.lat, 'lng', l.lng, 'at', l.updated_at)), '[]')
                from public.players p join public.locations l on l.player_id = p.id
                where p.game_id = g.id and p.team = me.team and p.id <> me.id and l.updated_at > now() - interval '2 minutes')
  );
  if me.team = 'hunter' then
    res := res || jsonb_build_object(
      'pings', (select coalesce(jsonb_agg(x order by x.created_at desc, x.id desc), '[]') from (
                  select id, seq, kind, snapshot, created_at from public.pings where game_id = g.id order by created_at desc, id desc limit 6) x),
      'photos', (select coalesce(jsonb_agg(jsonb_build_object('player_id', h.player_id, 'seq', h.ping_seq, 'photo', h.photo, 'uploaded_at', h.uploaded_at)), '[]')
                 from public.hints h where h.game_id = g.id and h.photo is not null
                 and (p_photos_since is null or h.uploaded_at > p_photos_since)),
      'my_claims', (select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'ghost_id', c.ghost_id, 'status', c.status)), '[]')
                 from public.catches c where c.hunter_id = me.id and c.created_at > now() - interval '2 minutes'),
      'ghost_gps', case when g.status = 'live' and now() >= g.hunt_starts_at then
                 (select coalesce(jsonb_agg(jsonb_build_object('id', p.id,
                    'age_s', case when l.updated_at is null then null else floor(extract(epoch from now() - l.updated_at))::int end)), '[]')
                  from public.players p left join public.locations l on l.player_id = p.id
                  where p.game_id = g.id and p.team = 'ghost') else '[]'::jsonb end,
      'sniff', public._sniff_level(me),
      'someone_near', case when g.hunter_sense and g.status = 'live' then public._buzz(me, 'ghost') > 0 else false end);
  else
    res := res || jsonb_build_object(
      'last_seen', (select e from public.pings pg, jsonb_array_elements(pg.snapshot) e
                    where pg.game_id = g.id and pg.kind <> 'radar' and e->>'id' = me.id::text and e->>'lat' is not null order by pg.created_at desc, pg.id desc limit 1),
      'hint_due', (select jsonb_build_object('seq', h.ping_seq, 'deadline', h.deadline) from public.hints h
                   where h.player_id = me.id and h.photo is null and not h.penalized and h.deadline > now()
                   order by h.ping_seq desc limit 1),
      'catch_request', (select jsonb_build_object('id', c.id, 'hunter_id', c.hunter_id) from public.catches c
                   where c.ghost_id = me.id and c.status = 'pending' order by c.created_at desc limit 1),
      'sniffed_until', (select max(u.used_at) + interval '30 seconds' from public.powers_used u
                   where u.game_id = g.id and u.power = 'sniff' and u.target = me.id and u.used_at > now() - interval '30 seconds'),
      'heartbeat', case when g.status = 'live' and now() >= g.hunt_starts_at then public._buzz(me, 'hunter') else 0 end);
  end if;
  return res;
end $function$;
