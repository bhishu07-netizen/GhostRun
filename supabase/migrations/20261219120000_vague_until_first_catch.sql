-- Hunter progression: until the first catch, pings only give hunters a vague area.
-- Each ghost's spot is moved a random distance (up to 200 m) in a random direction and sent
-- with vague = true and r = 200, so the real spot is somewhere inside that circle.
-- After the first confirmed catch (games.catches > 0), pings show exact spots again.
-- Ghosts without a recent fix stay exactly as before (no position, no_gps = true).
create or replace function public._snapshot(p_game uuid, p_only uuid default null)
 returns jsonb language sql security definer set search_path to 'public'
as $function$
  with g as (select catches = 0 as vague from public.games where id = p_game),
  x as (
    select p.id, l.lat, l.lng, l.acc, l.updated_at,
           l.updated_at is null or l.updated_at < now() - interval '2 minutes' as no_gps,
           200 * sqrt(random()) as k, 2 * pi() * random() as a
    from public.players p left join public.locations l on l.player_id = p.id
    where p.game_id = p_game and p.team = 'ghost' and (p_only is null or p.id = p_only)
  )
  select coalesce(jsonb_agg(
    case when (select vague from g) and x.lat is not null then
      jsonb_build_object('id', x.id, 'at', x.updated_at, 'no_gps', x.no_gps, 'vague', true, 'r', 200, 'acc', null,
        'lat', x.lat + (x.k * cos(x.a)) / 111320.0,
        'lng', x.lng + (x.k * sin(x.a)) / (111320.0 * cos(radians(x.lat))))
    else
      jsonb_build_object('id', x.id, 'lat', x.lat, 'lng', x.lng, 'acc', x.acc, 'at', x.updated_at, 'no_gps', x.no_gps)
    end), '[]'::jsonb)
  from x;
$function$;

revoke all on function public._snapshot(uuid, uuid) from public, anon, authenticated;
