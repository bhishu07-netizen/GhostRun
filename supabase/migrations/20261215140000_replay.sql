-- Match replay: everyone's path during a game, kept 24 hours, shown only to that game's
-- players and only after the game ends. The story card uses stats from the same call.

alter table public.games add column if not exists ended_at timestamptz;

create table if not exists public.tracks (
  id bigserial primary key,
  game_id uuid not null references public.games(id) on delete cascade,
  player_id uuid not null references public.players(id) on delete cascade,
  at timestamptz not null default now(),
  lat double precision not null,
  lng double precision not null
);
create index if not exists tracks_player_at on public.tracks(player_id, at);
create index if not exists tracks_game on public.tracks(game_id);
create index if not exists tracks_at on public.tracks(at);
alter table public.tracks enable row level security;
revoke all on public.tracks from public, anon, authenticated;
revoke all on sequence public.tracks_id_seq from public, anon, authenticated;

-- update_location now checks its input and keeps one path point every 10 s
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
  insert into public.locations(player_id, game_id, lat, lng, acc, updated_at)
  values (me.id, me.game_id, p_lat, p_lng, p_acc, now())
  on conflict (player_id) do update set lat = excluded.lat, lng = excluded.lng, acc = excluded.acc, updated_at = now();
  if not exists (select 1 from public.tracks where player_id = me.id and at > now() - interval '10 seconds') then
    insert into public.tracks(game_id, player_id, lat, lng) values (me.game_id, me.id, p_lat, p_lng);
  end if;
end $$;

create or replace function public._end(p_game uuid, p_winner text)
returns void language plpgsql security definer set search_path = public as $$
begin
  update public.games set status = 'ended', winner = p_winner, next_ping_at = null, ended_at = now() where id = p_game and status = 'live';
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

create or replace function public._tick_all()
returns void language plpgsql security definer set search_path = public as $$
declare r record;
begin
  for r in select id from public.games where status = 'live' loop
    begin
      perform public._tick(r.id);
    exception when others then
      raise warning 'ghostrun tick failed for %: %', r.id, sqlerrm;
    end;
  end loop;
  delete from public.push_outbox where created_at < now() - interval '10 minutes';
  if exists (select 1 from public.push_outbox) then
    perform public._push_kick_now();
  end if;
  delete from public.tracks where at < now() - interval '1 day';
  delete from public.games where created_at < now() - interval '1 day';
end $$;

-- The replay: paths (at most ~300 points each, seconds from the start), catches and stats.
create or replace function public.get_replay(p_player uuid, p_secret text)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare me public.players; g public.games; v_end timestamptz;
begin
  me := public._auth(p_player, p_secret);
  select * into g from public.games where id = me.game_id;
  if g.status <> 'ended' or g.started_at is null then raise exception 'The replay is ready when the game ends.'; end if;
  v_end := coalesce(g.ended_at, (select max(at) from public.tracks where game_id = g.id), g.started_at);
  return jsonb_build_object(
    'started_at', g.started_at, 'hunt_starts_at', g.hunt_starts_at, 'ended_at', v_end,
    'winner', g.winner, 'mode', g.mode,
    'players', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', p.id, 'name', p.name, 'avatar', p.avatar,
        'start_team', case when p.caught_at is not null then 'ghost' else p.team end,
        'caught_at', p.caught_at, 'caught_by', p.caught_by,
        'catches', (select count(*) from public.players q where q.game_id = g.id and q.caught_by = p.id),
        'path', (select coalesce(jsonb_agg(jsonb_build_array(
                    greatest(0, round(extract(epoch from t.at - g.started_at)))::int,
                    round(t.lat::numeric, 5), round(t.lng::numeric, 5)) order by t.at), '[]'::jsonb)
                 from (select tr.at, tr.lat, tr.lng, row_number() over (order by tr.at) rn, count(*) over () n
                       from public.tracks tr where tr.player_id = p.id and tr.at <= v_end) t
                 where (t.rn - 1) % greatest(1, ceil(t.n / 300.0)::int) = 0)
      ) order by p.joined_at), '[]'::jsonb)
      from public.players p where p.game_id = g.id));
end $$;

revoke all on function public.get_replay(uuid, text) from public, authenticated;
grant execute on function public.get_replay(uuid, text) to anon;
revoke all on function public.update_location(uuid, text, double precision, double precision, real) from public, authenticated;
grant execute on function public.update_location(uuid, text, double precision, double precision, real) to anon;
revoke all on function public._end(uuid, text) from public, anon, authenticated;
revoke all on function public._tick_all() from public, anon, authenticated;
