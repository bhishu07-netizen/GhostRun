-- Ghostrun has no sign-in: browser entry points are for anon only, like the others.
revoke execute on function public.rematch(uuid, text), public.save_push(uuid, text, jsonb),
  public.set_powers(uuid, text, boolean), public.set_rules(uuid, text, int, int, int, boolean),
  public.set_zone(uuid, text, double precision, double precision, int),
  public.use_power(uuid, text, text, uuid, double precision, double precision) from authenticated;
revoke execute on function public._remember_zone_start() from public, anon, authenticated;
