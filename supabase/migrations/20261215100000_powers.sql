-- Powers: each player can use each power once per game, enforced here.
--   Ghosts:  decoy  - the next ping shows a spot the ghost picked, 150-300 m from where they really are
--            vanish - the ghost is left out of the next ping (and owes no photo hint for it)
--   Hunters: radar  - right now, a 250 m circle for every ghost; the real spot is somewhere inside it,
--                     and only the circle's centre is ever sent
--            sniff  - for 30 s, how hot or cold one ghost is (never a distance); that ghost is told
-- Everyone hears "Someone used <power>!" but never who. Quick mode has powers off unless the host
-- turns them on; the other modes always have them. Hunter powers only work after the head start.

create table public.powers_used (
  player_id   uuid not null references public.players(id) on delete cascade,
  game_id     uuid not null references public.games(id) on delete cascade,
  power       text not null check (power in ('decoy', 'vanish', 'radar', 'sniff')),
  used_at     timestamptz not null default now(),
  target      uuid references public.players(id) on delete cascade,
  data        jsonb,
  consumed_at timestamptz,
  primary key (player_id, power)
);
create index on public.powers_used(game_id);
alter table public.powers_used enable row level security;
revoke all on public.powers_used from anon, authenticated;

alter table public.pings drop constraint if exists pings_kind_check;
alter table public.pings add constraint pings_kind_check check (kind in ('ping', 'penalty', 'zone', 'radar'));

alter table public.games add column powers boolean; -- null = default for the mode

create or replace function public._powers_on(g public.games)
 returns boolean language sql immutable set search_path to 'public'
as $$ select coalesce(g.powers, g.mode <> 'quick') $$;

-- host only, lobby only, Quick mode only (the other modes always have powers)
create or replace function public.set_powers(p_player uuid, p_secret text, p_on boolean)
 returns void language plpgsql security definer set search_path to 'public', 'extensions'
as $$
declare me public.players; g public.games;
begin
  me := public._auth(p_player, p_secret);
  select * into g from public.games where id = me.game_id for update;
  if g.host_id <> me.id then raise exception 'Only the host can change the rules.'; end if;
  if g.status <> 'lobby' then raise exception 'The rules are locked once the game starts.'; end if;
  if g.mode <> 'quick' then raise exception 'Powers are always on in this mode.'; end if;
  update public.games set powers = coalesce(p_on, false) where id = g.id;
end $$;

-- hot/cold for a hunter's active sniff; never a distance
create or replace function public._sniff_level(me public.players)
 returns jsonb language plpgsql stable security definer set search_path to 'public'
as $$
declare u public.powers_used; lh public.locations; lg public.locations; v_d double precision;
begin
  select * into u from public.powers_used where player_id = me.id and power = 'sniff' and used_at > now() - interval '30 seconds';
  if u.player_id is null then return null; end if;
  select * into lh from public.locations where player_id = me.id and updated_at > now() - interval '60 seconds';
  select * into lg from public.locations where player_id = u.target and updated_at > now() - interval '60 seconds';
  if lh.player_id is null or lg.player_id is null
     or not exists (select 1 from public.players where id = u.target and team = 'ghost') then
    return jsonb_build_object('target', u.target, 'level', 'unknown', 'until', u.used_at + interval '30 seconds');
  end if;
  v_d := public._dist_m(lh.lat, lh.lng, lg.lat, lg.lng);
  return jsonb_build_object('target', u.target, 'until', u.used_at + interval '30 seconds',
    'level', case when v_d < 50 then 'burning' when v_d < 150 then 'hot' when v_d < 400 then 'warm' else 'cold' end);
end $$;

create or replace function public.use_power(p_player uuid, p_secret text, p_power text,
                                            p_target uuid default null, p_lat double precision default null, p_lng double precision default null)
 returns void language plpgsql security definer set search_path to 'public', 'extensions'
as $$
declare me public.players; g public.games; l public.locations; v_d double precision; v_snap jsonb;
  v_label text := case p_power when 'decoy' then 'Decoy' when 'vanish' then 'Vanish' when 'radar' then 'Radar scan' when 'sniff' then 'Sniff' end;
begin
  me := public._auth(p_player, p_secret);
  select * into g from public.games where id = me.game_id for update;
  if v_label is null then raise exception 'Unknown power.'; end if;
  if g.status <> 'live' then raise exception 'Powers only work during a game.'; end if;
  if not public._powers_on(g) then raise exception 'Powers are off in this game.'; end if;
  if p_power in ('decoy', 'vanish') and me.team <> 'ghost' then raise exception 'Only ghosts can use %.', v_label; end if;
  if p_power in ('radar', 'sniff') and me.team <> 'hunter' then raise exception 'Only hunters can use %.', v_label; end if;
  if p_power in ('radar', 'sniff') and now() < g.hunt_starts_at then raise exception 'Wait for the head start to end.'; end if;
  if p_power in ('decoy', 'vanish') and g.next_ping_at is null then raise exception 'There are no pings in this game.'; end if;
  if exists (select 1 from public.powers_used where player_id = me.id and power = p_power) then
    raise exception 'You already used %.', v_label;
  end if;

  if p_power = 'decoy' then
    if p_lat is null or p_lng is null or p_lat not between -90 and 90 or p_lng not between -180 and 180 then
      raise exception 'Pick a spot on the map for your decoy.';
    end if;
    select * into l from public.locations where player_id = me.id and updated_at > now() - interval '2 minutes';
    if l.player_id is null then raise exception 'We need your GPS to place a decoy.'; end if;
    v_d := public._dist_m(l.lat, l.lng, p_lat, p_lng);
    if v_d < 150 or v_d > 300 then raise exception 'Put the decoy 150 to 300 m from where you are (that spot is % m).', round(v_d)::int; end if;
    insert into public.powers_used(player_id, game_id, power, data) values (me.id, g.id, 'decoy', jsonb_build_object('lat', p_lat, 'lng', p_lng));
  elsif p_power = 'vanish' then
    insert into public.powers_used(player_id, game_id, power) values (me.id, g.id, 'vanish');
  elsif p_power = 'radar' then
    -- move each centre a random distance (up to 250 m) in a random direction, so the real spot is inside the circle
    select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'r', 250, 'at', now(),
             'lat', x.lat + (x.k * cos(x.a)) / 111320.0,
             'lng', x.lng + (x.k * sin(x.a)) / (111320.0 * cos(radians(x.lat))))), '[]'::jsonb) into v_snap
    from (select p.id, l2.lat, l2.lng, 250 * sqrt(random()) k, 2 * pi() * random() a
          from public.players p join public.locations l2 on l2.player_id = p.id
          where p.game_id = g.id and p.team = 'ghost' and l2.updated_at > now() - interval '2 minutes') x;
    insert into public.powers_used(player_id, game_id, power) values (me.id, g.id, 'radar');
    insert into public.pings(game_id, seq, kind, snapshot) values (g.id, g.ping_seq, 'radar', v_snap);
  elsif p_power = 'sniff' then
    if not exists (select 1 from public.players where id = p_target and game_id = g.id and team = 'ghost') then
      raise exception 'Pick a ghost to sniff.';
    end if;
    insert into public.powers_used(player_id, game_id, power, target) values (me.id, g.id, 'sniff', p_target);
    perform public._notify(g.id, null, p_target, 'A hunter is sniffing you', 'For 30 seconds they can tell if they are getting warmer. Move!', 'sniffed');
  end if;

  perform public._notify(g.id, null, null, format('Someone used %s!', v_label),
    case p_power when 'decoy' then 'The next ping may not be what it seems.'
                 when 'vanish' then 'One ghost will be missing from the next ping.'
                 when 'radar' then 'Hunters got a rough fix on every ghost.'
                 else 'A hunter is closing in on someone.' end, 'power');
end $$;

revoke all on function public._powers_on(public.games), public._sniff_level(public.players) from public, anon, authenticated;
revoke all on function public.set_powers(uuid, text, boolean),
  public.use_power(uuid, text, text, uuid, double precision, double precision) from public;
grant execute on function public.set_powers(uuid, text, boolean),
  public.use_power(uuid, text, text, uuid, double precision, double precision) to anon;

create or replace function public._tick(p_game uuid)
 returns void language plpgsql security definer set search_path to 'public'
as $$
declare g public.games; h record; v_r int; v_snap jsonb; d record; v_gone uuid[] := '{}';
begin
  select * into g from public.games where id = p_game for update;
  if g.status <> 'live' then return; end if;
  if not exists (select 1 from public.players where game_id = g.id and team = 'ghost') then
    perform public._end(g.id, 'hunters'); return;
  end if;
  if g.ends_at is not null and now() >= g.ends_at then
    perform public._end(g.id, 'ghosts'); return;
  end if;
  if not g.hunt_announced and now() >= g.hunt_starts_at then
    update public.games set hunt_announced = true where id = g.id;
    perform public._notify(g.id, 'hunter', null, 'Go hunt!', 'The head start is over. Find the ghosts.', 'hunt');
    perform public._notify(g.id, 'ghost', null, 'Hunters are coming', 'The head start is over. Stay hidden.', 'hunt');
  end if;
  if g.next_ping_at is not null and g.warned_seq < g.ping_seq + 1
     and now() >= g.next_ping_at - interval '75 seconds' and now() < g.next_ping_at then
    update public.games set warned_seq = g.ping_seq + 1 where id = g.id;
    perform public._notify(g.id, 'ghost', null, 'Ping in 1 minute',
      'Open Ghostrun now. Hunters are about to see your spot, and you will need to send a photo hint.', 'ping-soon');
  end if;
  if g.next_ping_at is not null and now() >= g.next_ping_at then
    update public.games set ping_seq = ping_seq + 1 where id = g.id returning * into g;
    v_snap := public._snapshot(g.id);
    -- powers waiting for this ping: a decoy swaps in the chosen spot, a vanish drops the ghost
    for d in select u.* from public.powers_used u join public.players p on p.id = u.player_id
             where u.game_id = g.id and u.power in ('decoy', 'vanish') and u.consumed_at is null and p.team = 'ghost' loop
      if d.power = 'decoy' then
        v_snap := (select coalesce(jsonb_agg(case when e->>'id' = d.player_id::text
                     then e || jsonb_build_object('lat', d.data->'lat', 'lng', d.data->'lng', 'acc', 12, 'at', now(), 'no_gps', false)
                     else e end), '[]'::jsonb) from jsonb_array_elements(v_snap) e);
      else
        v_snap := (select coalesce(jsonb_agg(e), '[]'::jsonb) from jsonb_array_elements(v_snap) e where e->>'id' <> d.player_id::text)
                  || jsonb_build_array(jsonb_build_object('vanished', true));
        v_gone := v_gone || d.player_id;
      end if;
      update public.powers_used set consumed_at = now(), data = null where player_id = d.player_id and power = d.power;
    end loop;
    insert into public.pings(game_id, seq, kind, snapshot) values (g.id, g.ping_seq, 'ping', v_snap);
    insert into public.hints(game_id, player_id, ping_seq, deadline)
      select g.id, p.id, g.ping_seq, now() + interval '60 seconds' from public.players p
      where p.game_id = g.id and p.team = 'ghost' and not (p.id = any(v_gone)) on conflict do nothing;
    update public.games set next_ping_at = now() + make_interval(mins => public._interval_min(g)) where id = g.id;
    perform public._notify(g.id, 'ghost', null, 'Ping! Send your photo hint',
      'Hunters just saw your spot. You have 60 seconds to send a photo hint.', 'ping');
    perform public._notify(g.id, 'hunter', null, 'Ping!', 'Ghost positions are on the map.', 'ping');
    if g.shrink and g.zone_radius_m is not null and g.zone_radius_m > 100 then
      update public.games set zone_radius_m = greatest(100, round(zone_radius_m * 0.8)::int) where id = g.id
        returning zone_radius_m into v_r;
      perform public._notify(g.id, null, null, 'The zone is shrinking',
        format('It is now %s m around the centre. Stay inside.', v_r), 'shrink');
    end if;
  end if;
  for h in select * from public.hints where game_id = g.id and photo is null and not penalized and deadline < now() loop
    update public.hints set penalized = true where id = h.id;
    if exists (select 1 from public.players where id = h.player_id and team = 'ghost') then
      insert into public.pings(game_id, seq, kind, snapshot) values (g.id, h.ping_seq, 'penalty', public._snapshot(g.id, h.player_id));
    end if;
  end loop;
  select * into g from public.games where id = g.id;
  perform public._zone_check(g);
end $$;

create or replace function public._end(p_game uuid, p_winner text)
 returns void language plpgsql security definer set search_path to 'public'
as $$
begin
  update public.games set status = 'ended', winner = p_winner, next_ping_at = null where id = p_game and status = 'live';
  if not found then return; end if;
  perform public._notify(p_game, null, null,
    case when p_winner = 'hunters' then 'Hunters win!' else 'Ghosts win!' end,
    'The game is over. Open Ghostrun to see the results.', 'end');
  delete from public.locations where game_id = p_game;
  delete from public.hints where game_id = p_game;
  delete from public.push_subs where game_id = p_game;
  update public.pings set snapshot = '[]'::jsonb where game_id = p_game;
  update public.powers_used set data = null where game_id = p_game;
end $$;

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
      'pings', (select coalesce(jsonb_agg(x order by x.created_at desc), '[]') from (
                  select seq, kind, snapshot, created_at from public.pings where game_id = g.id order by created_at desc limit 6) x),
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
      'sniff', public._sniff_level(me));
  else
    res := res || jsonb_build_object(
      'last_seen', (select e from public.pings pg, jsonb_array_elements(pg.snapshot) e
                    where pg.game_id = g.id and pg.kind <> 'radar' and e->>'id' = me.id::text and e->>'lat' is not null order by pg.created_at desc limit 1),
      'hint_due', (select jsonb_build_object('seq', h.ping_seq, 'deadline', h.deadline) from public.hints h
                   where h.player_id = me.id and h.photo is null and not h.penalized and h.deadline > now()
                   order by h.ping_seq desc limit 1),
      'catch_request', (select jsonb_build_object('id', c.id, 'hunter_id', c.hunter_id) from public.catches c
                   where c.ghost_id = me.id and c.status = 'pending' order by c.created_at desc limit 1),
      'sniffed_until', (select max(u.used_at) + interval '30 seconds' from public.powers_used u
                   where u.game_id = g.id and u.power = 'sniff' and u.target = me.id and u.used_at > now() - interval '30 seconds'));
  end if;
  return res;
end $function$;
