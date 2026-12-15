-- Spectators and sticker chat.
-- * Late friends can watch a live game, and caught players can sit out and watch. Spectators
--   see where everyone was 2 minutes ago (never live), can't catch or use powers, and their
--   own location is never stored.
-- * Chat is stickers only (no text), rate limited: own team during a game, everyone in the
--   lobby and after the end.

alter table public.players drop constraint if exists players_team_check;
alter table public.players add constraint players_team_check check (team in ('hunter', 'ghost', 'spectator'));

-- teams in the lobby can only be hunter or ghost
create or replace function public.set_team(p_player uuid, p_secret text, p_target uuid, p_team text)
returns void language plpgsql security definer set search_path = public, extensions as $$
declare me public.players; g public.games;
begin
  me := public._auth(p_player, p_secret);
  if p_team is null or p_team not in ('hunter', 'ghost') then raise exception 'Pick hunter or ghost.'; end if;
  select * into g from public.games where id = me.game_id;
  if g.status <> 'lobby' then raise exception 'Teams are locked once the game starts.'; end if;
  if p_target <> me.id and g.host_id <> me.id then raise exception 'Only the host can move other players.'; end if;
  update public.players set team = p_team where id = p_target and game_id = me.game_id;
end $$;

create or replace function public.watch_game(p_code text, p_name text, p_avatar text, p_age_ok boolean)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare g public.games; v_p jsonb;
begin
  if p_age_ok is not true then raise exception 'You must be 13 or older to play.'; end if;
  select * into g from public.games where code = upper(btrim(p_code));
  if g.id is null then raise exception 'No game with that code.'; end if;
  if g.status = 'lobby' then raise exception 'That game has not started. Join it instead.'; end if;
  if g.status <> 'live' then raise exception 'That game has ended.'; end if;
  if (select count(*) from public.players where game_id = g.id and team = 'spectator') >= 8 then
    raise exception 'That game already has 8 spectators.';
  end if;
  v_p := public._new_player(g.id, p_name, p_avatar, 'spectator');
  return v_p || jsonb_build_object('game_id', g.id, 'code', g.code);
end $$;

-- a caught player can stop hunting and just watch, as long as another hunter is left
create or replace function public.sit_out(p_player uuid, p_secret text)
returns void language plpgsql security definer set search_path = public, extensions as $$
declare me public.players; g public.games;
begin
  me := public._auth(p_player, p_secret);
  select * into g from public.games where id = me.game_id for update;
  if g.status <> 'live' then raise exception 'The game is not running.'; end if;
  if me.team <> 'hunter' or me.caught_at is null then raise exception 'Only caught players can sit out.'; end if;
  if not exists (select 1 from public.players where game_id = g.id and team = 'hunter' and id <> me.id) then
    raise exception 'You are the last hunter. Keep hunting!';
  end if;
  update public.players set team = 'spectator' where id = me.id;
  delete from public.locations where player_id = me.id;
  delete from public.catches where hunter_id = me.id and status = 'pending';
end $$;

create table if not exists public.stickers (
  id bigserial primary key,
  game_id uuid not null references public.games(id) on delete cascade,
  player_id uuid not null references public.players(id) on delete cascade,
  channel text not null check (channel in ('hunter', 'ghost', 'spectator', 'all')),
  sticker text not null check (sticker in ('isee', 'run', 'gg', 'out', 'hiding', 'timesup')),
  created_at timestamptz not null default now()
);
create index if not exists stickers_game_time on public.stickers(game_id, created_at);
create index if not exists stickers_player_time on public.stickers(player_id, created_at);
alter table public.stickers enable row level security;
revoke all on public.stickers from public, anon, authenticated;
revoke all on sequence public.stickers_id_seq from public, anon, authenticated;

create or replace function public.send_sticker(p_player uuid, p_secret text, p_sticker text)
returns void language plpgsql security definer set search_path = public, extensions as $$
declare me public.players; g public.games;
begin
  me := public._auth(p_player, p_secret);
  if p_sticker is null or p_sticker not in ('isee', 'run', 'gg', 'out', 'hiding', 'timesup') then
    raise exception 'Unknown sticker.';
  end if;
  select * into g from public.games where id = me.game_id;
  if exists (select 1 from public.stickers where player_id = me.id and created_at > now() - interval '3 seconds') then
    raise exception 'Slow down a little.';
  end if;
  if (select count(*) from public.stickers where player_id = me.id and created_at > now() - interval '1 minute') >= 10 then
    raise exception 'That is a lot of stickers. Wait a minute.';
  end if;
  insert into public.stickers(game_id, player_id, channel, sticker)
  values (g.id, me.id, case when g.status = 'live' then me.team else 'all' end, p_sticker);
end $$;

create or replace function public.update_location(p_player uuid, p_secret text, p_lat double precision, p_lng double precision, p_acc real)
returns void language plpgsql security definer set search_path = public, extensions as $$
declare me public.players;
begin
  me := public._auth(p_player, p_secret);
  if p_lat is null or p_lng is null or not (p_lat between -90 and 90) or not (p_lng between -180 and 180)
     or (p_acc is not null and not (p_acc between 0 and 100000)) then
    raise exception 'Bad location.';
  end if;
  if not exists (select 1 from public.games where id = me.game_id and status = 'live') then return; end if;
  if me.team = 'spectator' then return; end if; -- spectators' locations are never stored
  insert into public.locations(player_id, game_id, lat, lng, acc, updated_at)
  values (me.id, me.game_id, p_lat, p_lng, p_acc, now())
  on conflict (player_id) do update set lat = excluded.lat, lng = excluded.lng, acc = excluded.acc, updated_at = now();
  if not exists (select 1 from public.tracks where player_id = me.id and at > now() - interval '10 seconds') then
    insert into public.tracks(game_id, player_id, lat, lng) values (me.game_id, me.id, p_lat, p_lng);
  end if;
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
       'hunter_sense', g.hunter_sense,
       'power_events', (select coalesce(jsonb_agg(jsonb_build_object('power', u.power, 'at', u.used_at) order by u.used_at), '[]'::jsonb)
                        from public.powers_used u where u.game_id = g.id and u.used_at > now() - interval '2 minutes')),
    'my_powers', (select coalesce(jsonb_agg(u.power), '[]'::jsonb) from public.powers_used u where u.player_id = me.id),
    'me', jsonb_build_object('id', me.id, 'name', me.name, 'avatar', me.avatar, 'team', me.team, 'out_since', me.out_since),
    'players', (select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'avatar', p.avatar, 'team', p.team,
                  'caught', not p.alive, 'caught_by', p.caught_by, 'online', p.last_seen > now() - interval '45 seconds') order by p.joined_at), '[]')
                from public.players p where p.game_id = g.id),
    'stickers', (select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'player_id', s.player_id, 'sticker', s.sticker, 'at', s.created_at) order by s.id), '[]'::jsonb)
                from (select * from public.stickers s where s.game_id = g.id and s.created_at > now() - interval '2 minutes'
                        and s.channel = case when g.status = 'live' then me.team else 'all' end
                      order by s.id desc limit 20) s),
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
  elsif me.team = 'spectator' then
    -- where everyone was 2 minutes ago (never live), from the replay path points
    res := res || jsonb_build_object('spectate', case when g.status <> 'live' then '[]'::jsonb else
      (select coalesce(jsonb_agg(jsonb_build_object('id', t.player_id, 'lat', t.lat, 'lng', t.lng, 'at', t.at)), '[]'::jsonb)
       from (select distinct on (tr.player_id) tr.player_id, tr.lat, tr.lng, tr.at
             from public.tracks tr join public.players p on p.id = tr.player_id
             where tr.game_id = g.id and p.team in ('hunter', 'ghost') and tr.at <= now() - interval '2 minutes'
             order by tr.player_id, tr.at desc) t) end);
  elsif me.team = 'ghost' then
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

revoke all on function public.watch_game(text, text, text, boolean) from public, authenticated;
grant execute on function public.watch_game(text, text, text, boolean) to anon;
revoke all on function public.sit_out(uuid, text) from public, authenticated;
grant execute on function public.sit_out(uuid, text) to anon;
revoke all on function public.send_sticker(uuid, text, text) from public, authenticated;
grant execute on function public.send_sticker(uuid, text, text) to anon;
revoke all on function public.set_team(uuid, text, uuid, text) from public, authenticated;
grant execute on function public.set_team(uuid, text, uuid, text) to anon;
revoke all on function public.update_location(uuid, text, double precision, double precision, real) from public, authenticated;
grant execute on function public.update_location(uuid, text, double precision, double precision, real) to anon;
revoke all on function public.get_state(uuid, text, timestamp with time zone) from public, authenticated;
grant execute on function public.get_state(uuid, text, timestamp with time zone) to anon;
