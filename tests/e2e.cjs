// End-to-end play-test: two phones (host hunter + ghost) against an in-memory copy of the server rules.
// Run: npm run build && npx vite preview --port 4173 & node tests/e2e.cjs   (needs `playwright` installed)
const { chromium, devices } = require('playwright');
// a desktop-width look at a screen, then back to the phone size
async function wide(pg, name) { const v = pg.viewportSize(); await pg.setViewportSize({ width: 1440, height: 900 }); await new Promise((r) => setTimeout(r, 900)); await pg.screenshot({ path: OUT + '/' + name }); await pg.setViewportSize(v); await new Promise((r) => setTimeout(r, 400)); }
const OUT = require('path').join(__dirname, 'screens'); require('fs').mkdirSync(OUT, { recursive: true });
// ---------- mock backend mirroring the Supabase functions ----------
const games = {}, players = {}, pushSubs = new Map(); let seq = 1, catchId = 1;
const nowIso = () => new Date().toISOString();
const err = (m) => ({ status: 400, body: { message: m } });
const interval = (g) => (g.rules || {}).ping || Math.max(5, (g.start_players <= 5 ? 15 : g.start_players <= 7 ? 20 : 25) - 5 * g.catches);
function auth(a) { const p = players[a.p_player]; if (!p || p.secret !== a.p_secret) throw err('not allowed'); return p; }
function newPlayer(g, name, avatar, team) { const id = 'p' + seq++; players[id] = { id, secret: 's' + id, game: g.id, name, avatar, team, alive: true, joined: seq }; return { player_id: id, secret: 's' + id, game_id: g.id, code: g.code }; }
const gp = (g) => Object.values(players).filter((p) => p.game === g.id);
function end(g, w) { if (g.status !== 'live') return; g.status = 'ended'; g.ended_at = nowIso(); g.winner = w; g.next_ping_at = null; g.hints = []; g.locs = {}; }
const distM = (a, b) => { const r = (d) => d * Math.PI / 180; const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2; return 2 * 6371000 * Math.asin(Math.sqrt(h)); };
function buzzLevel(g, me, team) { const a = g.locs[me.id]; if (!a || Date.now() - +new Date(a.at) > 60000) return 0; let lv = 0; for (const p of gp(g)) { if (p.team !== team || !p.alive) continue; const b = g.locs[p.id]; if (!b || Date.now() - +new Date(b.at) > 60000) continue; const d = distM(a, b); lv = Math.max(lv, d <= 20 ? 2 : d <= 50 ? 1 : 0); } return lv; }
function tick(g) {
  if (g.status === 'live' && g.zone) gp(g).filter((p) => p.team === 'ghost' && g.locs[p.id]).forEach((p) => {
    const l = g.locs[p.id]; const out = distM(g.zone, l) > g.zone.r + Math.max(l.acc || 0, 20);
    if (out && !p.out_since) p.out_since = nowIso(); if (!out) p.out_since = null;
  });
  if (g.status !== 'live') return;
  if (!gp(g).some((p) => p.team === 'ghost')) return end(g, 'hunters');
  if (g.ends_at && Date.now() >= +new Date(g.ends_at)) return end(g, 'ghosts');
  if (g.next_ping_at && Date.now() >= +new Date(g.next_ping_at)) {
    g.ping_seq++;
    let snap = (gp(g).filter((p) => p.team === 'ghost').map((p) => { const l = g.locs[p.id]; return l ? { id: p.id, ...l, no_gps: Date.now() - +new Date(l.at) > 120000, ...(g.catches === 0 ? { vague: true, r: 200 } : {}) } : { id: p.id, lat: null, lng: null, at: null, no_gps: true }; }));
    const waiting = (g.used || []).filter((u) => !u.consumed && (u.power === 'decoy' || u.power === 'vanish') && players[u.player] && players[u.player].team === 'ghost');
    const gone = new Set();
    waiting.forEach((u) => {
      u.consumed = true;
      if (u.power === 'decoy') snap = snap.map((e) => (e.id === u.player ? { ...e, lat: u.lat, lng: u.lng, acc: 12, at: nowIso() } : e));
      else { snap = snap.filter((e) => e.id !== u.player).concat([{ vanished: true }]); gone.add(u.player); }
    });
    g.pings.unshift({ seq: g.ping_seq, kind: 'ping', created_at: nowIso(), snapshot: snap });
    gp(g).filter((p) => p.team === 'ghost' && !gone.has(p.id)).forEach((p) => g.hints.push({ player: p.id, seq: g.ping_seq, deadline: new Date(Date.now() + 60000).toISOString(), photo: null }));
    g.next_ping_at = new Date(Date.now() + interval(g) * 60000).toISOString();
    if ((g.rules || {}).shrink && g.zone && g.zone.r > 100) g.zone = { ...g.zone, r: Math.max(100, Math.round(g.zone.r * 0.8)) };
  }
}
const api = {
  create_game(a) { if (!a.p_age_ok) throw err('18+'); const id = 'g' + seq++; const code = Object.keys(games).length ? Math.random().toString(36).slice(2, 6).toUpperCase().replace(/[^A-Z0-9]/g, 'X').padEnd(4, 'Z') : 'K7QX'; const g = games[id] = { id, code, mode: a.p_mode, status: 'lobby', catches: 0, ping_seq: 0, pings: [], hints: [], locs: {}, catchesList: [] }; const r = newPlayer(g, a.p_name, a.p_avatar, 'hunter'); g.host_id = r.player_id; return r; },
  join_game(a) { const g = Object.values(games).find((x) => x.code === a.p_code); if (!g) throw err('No game with that code.'); if (g.status !== 'lobby') throw err('That game already started.'); return newPlayer(g, a.p_name, a.p_avatar, 'ghost'); },
  watch_game(a) { const g = Object.values(games).find((x) => x.code === a.p_code); if (!g) throw err('No game with that code.'); if (g.status === 'lobby') throw err('That game has not started. Join it instead.'); if (g.status !== 'live') throw err('That game has ended.'); if (gp(g).filter((p) => p.team === 'spectator').length >= 8) throw err('That game already has 8 spectators.'); return newPlayer(g, a.p_name, a.p_avatar, 'spectator'); },
  sit_out(a) { const me = auth(a); const g = games[me.game]; if (g.status !== 'live') throw err('The game is not running.'); if (me.team !== 'hunter' || me.alive) throw err('Only caught players can sit out.'); if (!gp(g).some((p) => p.team === 'hunter' && p.id !== me.id)) throw err('You are the last hunter. Keep hunting!'); me.team = 'spectator'; delete g.locs[me.id]; },
  send_sticker(a) { const me = auth(a); const g = games[me.game]; if (!['isee', 'run', 'gg', 'out', 'hiding', 'timesup'].includes(a.p_sticker)) throw err('Unknown sticker.'); g.stickers = g.stickers || []; const mine = g.stickers.filter((x) => x.player_id === me.id); if (mine.some((x) => Date.now() - x.t < 3000)) throw err('Slow down a little.'); if (mine.filter((x) => Date.now() - x.t < 60000).length >= 10) throw err('That is a lot of stickers. Wait a minute.'); g.stickers.push({ id: seq++, player_id: me.id, sticker: a.p_sticker, channel: g.status === 'live' ? me.team : 'all', t: Date.now(), at: nowIso() }); },
  set_team(a) { const me = auth(a); players[a.p_target].team = a.p_team; },
  set_mode(a) { const me = auth(a); games[me.game].mode = a.p_mode; },
  start_game(a) { const me = auth(a); const g = games[me.game]; g.zone_start = g.zone ? g.zone.r : null; const ps = gp(g); if (!ps.some((p) => p.team === 'hunter') || !ps.some((p) => p.team === 'ghost')) throw err('You need at least 1 hunter and 1 ghost.'); Object.assign(g, { status: 'live', start_players: ps.length, started_at: nowIso(), hunt_starts_at: new Date(Date.now() + (g.mode === 'quick' ? 1 : ((g.rules || {}).head || 5)) * 60000).toISOString(), ends_at: g.mode === 'hour' ? new Date(Date.now() + ((g.rules || {}).len || 60) * 60000).toISOString() : null }); g.next_ping_at = g.mode !== 'quick' ? new Date(Date.now() + interval(g) * 60000).toISOString() : null; },
  update_location(a) { const me = auth(a); const g = games[me.game]; if (g.status === 'live' && me.team !== 'spectator') { g.locs[me.id] = { lat: a.p_lat, lng: a.p_lng, acc: a.p_acc, at: nowIso() }; (g.tracks = g.tracks || []).push({ player: me.id, at: Date.now(), lat: a.p_lat, lng: a.p_lng }); } },
  get_replay(a) { const me = auth(a); const g = games[me.game]; if (g.status !== 'ended') throw err('The replay is ready when the game ends.'); const st = +new Date(g.started_at);
    return { started_at: g.started_at, hunt_starts_at: g.hunt_starts_at, ended_at: g.ended_at, winner: g.winner, mode: g.mode, players: gp(g).map((p) => ({ id: p.id, name: p.name, avatar: p.avatar, start_team: p.caught_at ? 'ghost' : p.team, caught_at: p.caught_at || null, caught_by: p.caught_by || null, catches: gp(g).filter((q) => q.caught_by === p.id).length, path: (g.tracks || []).filter((t) => t.player === p.id).map((t) => [Math.round((t.at - st) / 1000), t.lat, t.lng]) })) }; },
  report_catch(a) { const me = auth(a); const g = games[me.game]; if (Date.now() < +new Date(g.hunt_starts_at)) throw err('Hold on, ghosts still have their head start.'); g.catchesList.push({ id: catchId++, hunter: me.id, ghost: a.p_ghost, status: 'pending', at: Date.now() }); },
  respond_catch(a) { const me = auth(a); const g = games[me.game]; const c = g.catchesList.find((x) => x.id === a.p_catch && x.ghost === me.id && x.status === 'pending'); if (!c) return; c.status = a.p_accept ? 'confirmed' : 'rejected'; if (a.p_accept) { Object.assign(me, { team: 'hunter', alive: false, caught_by: c.hunter, caught_at: nowIso() }); g.catches++; tick(g); } },
  upload_hint(a) { const me = auth(a); const g = games[me.game]; const h = g.hints.find((x) => x.player === me.id && x.seq === a.p_seq && !x.photo); if (!/^data:image\/jpeg;base64,/.test(a.p_photo) || a.p_photo.length > 400000) throw err('Photo must be a JPEG under 300 KB.'); if (!h) throw err('Too late'); h.photo = a.p_photo; h.uploaded_at = nowIso(); },
  end_game(a) { const me = auth(a); end(games[me.game], 'ghosts'); },
  rematch(a) {
    const me = auth(a); const g = games[me.game]; if (g.status !== 'ended') throw err('You can only start a rematch after the game ends.');
    const n = g.rematch_code && Object.values(games).find((x) => x.code === g.rematch_code && x.status === 'lobby');
    if (n) return api.join_game({ p_code: n.code, p_name: me.name, p_avatar: me.avatar, p_age_ok: true });
    const r = api.create_game({ p_mode: g.mode, p_name: me.name, p_avatar: me.avatar, p_age_ok: true });
    const ng = games[r.game_id]; ng.rules = g.rules; ng.zone = g.zone ? { ...g.zone, r: g.zone_start || g.zone.r } : null;
    g.rematch_code = ng.code; return r;
  },
  set_hunter_sense(a) { const me = auth(a); const g = games[me.game]; if (g.host_id !== me.id) throw err('Only the host can change this.'); if (g.status !== 'lobby') throw err('locked'); g.hunter_sense = !!a.p_on; },
  set_powers(a) { const me = auth(a); const g = games[me.game]; if (g.mode !== 'quick') throw err('Powers are always on in this mode.'); g.powers = !!a.p_on; },
  use_power(a) {
    const me = auth(a); const g = games[me.game]; g.used = g.used || [];
    const team = { decoy: 'ghost', vanish: 'ghost', radar: 'hunter', sniff: 'hunter' }[a.p_power];
    if (g.status !== 'live') throw err('Powers only work during a game.');
    if (team !== me.team) throw err('Wrong team.');
    if (g.used.some((u) => u.player === me.id && u.power === a.p_power)) throw err('You already used it.');
    if (team === 'hunter' && Date.now() < +new Date(g.hunt_starts_at)) throw err('Wait for the head start to end.');
    g.used.push({ player: me.id, power: a.p_power, at: nowIso(), target: a.p_target, lat: a.p_lat, lng: a.p_lng });
    if (a.p_power === 'radar') g.pings.unshift({ seq: g.ping_seq, kind: 'radar', created_at: nowIso(), snapshot: gp(g).filter((x) => x.team === 'ghost' && g.locs[x.id]).map((x) => ({ id: x.id, lat: g.locs[x.id].lat + 0.001, lng: g.locs[x.id].lng, r: 250 })) });
  },
  set_rules(a) { const me = auth(a); const g = games[me.game]; if (g.host_id !== me.id) throw err('Only the host can change the rules.'); if (g.status !== 'lobby') throw err('locked'); g.rules = { head: a.p_head, len: a.p_len, ping: a.p_ping, shrink: !!a.p_shrink }; },
  set_zone(a) { const me = auth(a); const g = games[me.game]; if (g.host_id !== me.id) throw err('Only the host can set the play zone.'); if (g.status !== 'lobby') throw err('The play zone is locked once the game starts.'); g.zone = a.p_radius == null ? null : { lat: a.p_lat, lng: a.p_lng, r: a.p_radius }; },
  save_push(a) { const me = auth(a); if (!/^https:\/\//.test(a.p_sub && a.p_sub.endpoint)) throw err('bad sub'); pushSubs.set(a.p_sub.endpoint, me.id); },
  leave_game(a) { const me = auth(a); delete players[me.id]; const g = games[me.game]; if (g.host_id === me.id) { const n = gp(g)[0]; g.host_id = n && n.id; } if (g.status === 'live') tick(g); },
  get_state(a) {
    const me = auth(a); const g = games[me.game]; tick(g);
    const res = { now: nowIso(), game: { id: g.id, code: g.code, mode: g.mode, status: g.status, host_id: g.host_id, started_at: g.started_at, hunt_starts_at: g.hunt_starts_at, ends_at: g.ends_at, next_ping_at: g.next_ping_at, catches: g.catches, ping_seq: g.ping_seq, winner: g.winner, rematch_code: g.rematch_code || null, hunter_sense: !!g.hunter_sense, powers_on: g.powers == null ? g.mode !== 'quick' : g.powers, power_events: (g.used || []).filter((u) => Date.now() - +new Date(u.at) < 120000).map((u) => ({ power: u.power, at: u.at })), interval_min: g.mode === 'quick' || g.status === 'lobby' ? null : interval(g), zone: g.zone || null, rules: { head: null, len: null, ping: null, shrink: false, ...(g.rules || {}) } },
      my_powers: (g.used || []).filter((u) => u.player === me.id).map((u) => u.power),
      me: { id: me.id, name: me.name, avatar: me.avatar, team: me.team, out_since: me.out_since || null },
      players: gp(g).map((p) => ({ id: p.id, name: p.name, avatar: p.avatar, team: p.team, caught: !p.alive, caught_by: p.caught_by || null, online: true })),
      teammates: gp(g).filter((p) => p.team === me.team && p.id !== me.id && g.locs[p.id]).map((p) => ({ id: p.id, ...g.locs[p.id] })),
      stickers: (g.stickers || []).filter((x) => Date.now() - x.t < 120000 && x.channel === (g.status === 'live' ? me.team : 'all')).slice(-20).map((x) => ({ id: x.id, player_id: x.player_id, sticker: x.sticker, at: x.at })) };
    if (me.team === 'spectator') { res.spectate = g.status !== 'live' ? [] : gp(g).filter((p) => p.team === 'hunter' || p.team === 'ghost').map((p) => (g.tracks || []).filter((t) => t.player === p.id && Date.now() - t.at >= 120000).pop()).filter(Boolean).map((t) => ({ id: t.player, lat: t.lat, lng: t.lng, at: new Date(t.at).toISOString() })); return res; }
    if (me.team === 'hunter') Object.assign(res, { pings: g.pings.slice(0, 6), photos: g.hints.filter((h) => h.photo && (!a.p_photos_since || h.uploaded_at > a.p_photos_since)).map((h) => ({ player_id: h.player, seq: h.seq, photo: h.photo, uploaded_at: h.uploaded_at })), my_claims: g.catchesList.filter((c) => c.hunter === me.id).map((c) => ({ id: c.id, ghost_id: c.ghost, status: c.status })),
      someone_near: !!g.hunter_sense && g.status === 'live' && buzzLevel(g, me, 'ghost') > 0,
      sniff: (() => { const u = (g.used || []).find((x) => x.power === 'sniff' && x.player === me.id && Date.now() - +new Date(x.at) < 30000); return u ? { target: u.target, level: 'hot', until: new Date(+new Date(u.at) + 30000).toISOString() } : null; })(),
      ghost_gps: g.status === 'live' && Date.now() >= +new Date(g.hunt_starts_at) ? gp(g).filter((p) => p.team === 'ghost').map((p) => ({ id: p.id, age_s: g.locs[p.id] ? Math.floor((Date.now() - +new Date(g.locs[p.id].at)) / 1000) : null })) : [] });
    else { const ls = g.pings.filter((p) => p.kind !== 'radar').flatMap((p) => p.snapshot.map((e) => ({ ...e, at: e.at || p.created_at }))).find((s) => s.id === me.id && s.lat != null); const hd = g.hints.find((h) => h.player === me.id && !h.photo && Date.now() < +new Date(h.deadline)); const cr = g.catchesList.filter((c) => c.ghost === me.id && c.status === 'pending').pop();
      Object.assign(res, { heartbeat: g.status === 'live' && Date.now() >= +new Date(g.hunt_starts_at) ? buzzLevel(g, me, 'hunter') : 0, last_seen: ls || null, hint_due: hd ? { seq: hd.seq, deadline: hd.deadline } : null, catch_request: cr ? { id: cr.id, hunter_id: cr.hunter } : null, sniffed_until: (() => { const u = (g.used || []).find((x) => x.power === 'sniff' && x.target === me.id && Date.now() - +new Date(x.at) < 30000); return u ? new Date(+new Date(u.at) + 30000).toISOString() : null; })() }); }
    return res;
  },
};
const calls = [];
async function wire(ctx) {
  await ctx.route(/openfreemap\.org|arcgisonline\.com/, (r) => r.abort());
  await ctx.route(/supabase\.co\/rest\/v1\/rpc\/(\w+)/, async (route) => {
    const fn = route.request().url().split('/rpc/')[1]; const args = JSON.parse(route.request().postData() || '{}'); calls.push(fn);
    try { const out = api[fn](args); await route.fulfill({ status: 200, contentType: 'application/json', body: out === undefined ? '' : JSON.stringify(out) }); }
    catch (e) { await route.fulfill({ status: e.status || 500, contentType: 'application/json', body: JSON.stringify(e.body || { message: String(e) }) }); }
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = []; const check = (name, ok, extra = '') => { results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`); };

(async () => {
  // CHROME_PATH lets the test run on a machine with its own Chromium build
  const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH, args: ['--no-sandbox', '--use-gl=swiftshader', '--enable-unsafe-swiftshader'] } : {});
  const mk = async (lat, lng, device = 'Pixel 7') => { const ctx = await browser.newContext({ ...devices[device], ...(lat ? { geolocation: { latitude: lat, longitude: lng, accuracy: 10 }, permissions: ['geolocation'] } : { permissions: [] }) }); await wire(ctx);
    // headless Chromium has no push service: fake the permission prompt and the subscription
    await ctx.addInitScript(() => { window.__shared = null; navigator.canShare = (d) => !!(d && d.files); navigator.share = async (d) => { const f = d.files && d.files[0]; const b = f ? await createImageBitmap(f) : null; window.__storyUrl = f ? await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(f); }) : null; window.__shared = { name: f && f.name, type: f && f.type, size: f && f.size, w: b && b.width, h: b && b.height, text: d.text }; }; });
    await ctx.addInitScript(() => { window.__buzz = []; navigator.vibrate = (p) => { window.__buzz.push(p); return true; }; });
    await ctx.addInitScript(() => {
      if (!window.Notification || !window.PushManager) return;
      let perm = 'default';
      Object.defineProperty(Notification, 'permission', { get: () => perm });
      Notification.requestPermission = async () => { perm = 'granted'; return perm; };
      const sub = { endpoint: 'https://push.example.test/' + Math.random().toString(36).slice(2), toJSON() { return { endpoint: this.endpoint, keys: { p256dh: 'BKtestkey', auth: 'authtest' } }; } };
      PushManager.prototype.getSubscription = async () => null;
      PushManager.prototype.subscribe = async () => sub;
    }); const page = await ctx.newPage(); const errs = []; page.on('pageerror', (e) => errs.push(e.message)); page.on('console', (m) => { if (m.type() === 'error' && !/openfreemap|Failed to load resource|ERR_FAILED|AJAXError/i.test(m.text())) errs.push(m.text()); }); page.errs = errs; return page; };
  const host = await mk(30.7701, 76.5759), ghost = await mk(30.7712, 76.5771), dark = await mk(null);
  const URL = 'http://localhost:4173/';
  // fast loading: the first screen works before the big map code arrives, and the map follows
  {
    const fs = require('fs'), dist = require('path').join(__dirname, '..', 'dist', 'assets');
    const mainJs = fs.readdirSync(dist).find((f) => /^main-.*\.js$/.test(f));
    const kb = Math.round(fs.statSync(require('path').join(dist, mainJs)).size / 1024);
    check('first-screen script is small (map code split off)', kb < 120, `${kb} KB`);
    const fast = await mk(30.7701, 76.5759); let release; const held = new Promise((r) => { release = r; });
    await fast.route(/\/assets\/map-[^/]*\.(js|css)$/, async (r) => { await held; r.continue(); });
    const t0 = Date.now(); await fast.goto(URL, { waitUntil: 'domcontentloaded' }); await fast.waitForSelector('#pGo', { timeout: 5000 });
    check('profile screen shows while the map is still loading', !(await fast.$('.maplibregl-canvas')), `${Date.now() - t0} ms`);
    check('no signup needed: just a name and avatar', await fast.isVisible('#pName') && !(await fast.$('input[type=password], input[type=email]')));
    release(); await fast.waitForSelector('.maplibregl-canvas', { timeout: 8000 }).catch(() => {});
    check('map loads right after', !!(await fast.$('.maplibregl-canvas')));
    check('fast page: no JS errors', fast.errs.length === 0, fast.errs.slice(0, 3).join(' | '));
    await fast.context().close();
  }
  for (const [pg, name, av] of [[host, 'Bhishu', 'hunter'], [ghost, 'Riya', 'sneak'], [dark, 'Kabir', 'shadow']]) {
    await pg.goto(URL); await pg.waitForSelector('#pGo');
    await pg.click('#pGo'); check(`${name}: empty profile shows error`, await pg.isVisible('#pErr'));
    await pg.fill('#pName', name); await pg.click(`[data-av="${av}"]`);
    await pg.selectOption('#pYear', String(new Date().getFullYear() - 16)); await pg.click('#pGo');
    check(`${name}: under-18 blocked`, /18/.test(await pg.textContent('#pErr')));
    await pg.selectOption('#pYear', '2004'); await pg.click('#pGo');
    check(`${name}: reaches home`, await pg.isVisible('#hHost'));
  }
  await host.screenshot({ path: OUT + '/01-home.png' });
  await wide(host, '10-desktop-home.png');
  // map buttons on the home screen: compass (North up), satellite, centre on me
  const ctl = (pg, k) => pg.getAttribute('.mapctl', 'data-' + k);
  check('map buttons show on home', await host.isVisible('.mapctl'));
  check('map opens zoomed in (street level)', +(await ctl(host, 'zoom')) >= 16.5, await ctl(host, 'zoom'));
  await host.click('#mcSat');
  check('satellite switches on', (await ctl(host, 'type')) === 'satellite' && (await host.getAttribute('#mcSat', 'aria-pressed')) === 'true');
  check('satellite choice is remembered', (await host.evaluate(() => localStorage.getItem('gr.maptype'))) === 'satellite');
  await host.click('#mcSat');
  check('back to the Ghostrun map', (await ctl(host, 'type')) === 'pastel' && (await host.evaluate(() => localStorage.getItem('gr.maptype'))) === 'pastel');
  await host.click('#mcCompass'); await sleep(900);
  check('North up turns on and points north', (await host.getAttribute('#mcCompass', 'aria-pressed')) === 'true' && (await ctl(host, 'bearing')) === '0', await ctl(host, 'bearing'));
  await host.click('#mcCompass');
  check('Default mode lets the map rotate again', (await host.getAttribute('#mcCompass', 'aria-pressed')) === 'false');
  await host.click('#mcLoc'); await sleep(1800);
  check('centre on me zooms in on the player', +(await ctl(host, 'zoom')) >= 17.1, await ctl(host, 'zoom'));
  await dark.click('#mcLoc'); await sleep(700);
  check('no location permission: friendly hint', /Allow location/.test(await dark.textContent('.mc-hint')));
  await host.screenshot({ path: OUT + '/01b-home-map-buttons.png' });
  await ghost.fill('#hCode', 'ZZZZ'); await ghost.click('#hJoin'); await sleep(300);
  check('bad code error shown', /No game/.test(await ghost.textContent('#hErr')));
  await host.click('[data-mode="endless"]'); await host.click('#hHost'); await host.waitForSelector('.codebox');
  await ghost.fill('#hCode', 'k7qx'); await ghost.click('#hJoin'); await ghost.waitForSelector('.codebox');
  await dark.fill('#hCode', 'K7QX'); await dark.click('#hJoin'); await dark.waitForSelector('.codebox');
  await sleep(3500);
  check('host lobby lists all 3 players', (await host.$$('.pl')).length === 3);
  check('lobby shows ping ladder for endless', await host.isVisible('.ladder'));
  check('ghost sees waiting text', await ghost.isVisible('.waiting'));
  // sticker chat in the lobby: everyone sees it, no text box anywhere
  await ghost.click('#lStick'); await ghost.waitForSelector('.sticker-sheet');
  check('sticker picker has the 6 stickers and no text input', (await ghost.$$('.st-btn')).length === 6 && !(await ghost.$('.sticker-sheet input, .sticker-sheet textarea')));
  await ghost.screenshot({ path: OUT + '/02c-sticker-picker.png' });
  await ghost.click('.st-btn[data-st="run"]'); await sleep(200);
  check('picker closes after sending', !(await ghost.$('.sticker-sheet')));
  await host.waitForSelector('.sticker-bubble[data-sticker="run"]', { timeout: 5000 }).catch(() => {});
  check('host sees the lobby sticker with who sent it', /Riya/.test((await host.textContent('.sticker-bubble[data-sticker="run"]').catch(() => '')) || ''));
  await host.screenshot({ path: OUT + '/02d-sticker-bubble.png' });
  await sleep(3200); await ghost.click('#lStick'); await ghost.click('.st-btn[data-st="gg"]'); await ghost.waitForSelector('.sticker-sheet', { state: 'detached' });
  await ghost.click('#lStick'); await ghost.click('.st-btn[data-st="out"]'); await ghost.waitForSelector('#stErr:not([hidden])', { timeout: 3000 }).catch(() => {});
  check('stickers are rate limited', /Slow down/.test(await ghost.textContent('#stErr')));
  await ghost.click('#stClose');
  // alerts: offered in the lobby, one tap links this phone to the game
  check('service worker registered', await host.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => !!r)));
  check('lobby offers Turn on alerts', await ghost.isVisible('#alertsOn'));
  await ghost.click('#alertsOn'); await sleep(600);
  const ghostId = JSON.parse(await ghost.evaluate(() => localStorage.getItem('gr.session'))).player_id;
  check('alerts link this phone to the game', [...pushSubs.values()].includes(ghostId));
  await sleep(3200);
  check('lobby shows alerts are on', /Alerts are on/.test(await ghost.textContent('#alertsBox')));
  // the lobby is taller than a phone: it must take touches and keep its scroll across polls
  check('lobby layer takes touches (iOS scroll)', (await host.evaluate(() => getComputedStyle(document.getElementById('screen')).pointerEvents)) === 'auto');
  const scrolled = await host.evaluate(() => { const s = document.getElementById('screen'); s.scrollTop = 1e6; return s.scrollTop; });
  await sleep(3500);
  const after = await host.evaluate(() => document.getElementById('screen').scrollTop);
  check('lobby scroll survives a poll', scrolled > 0 && Math.abs(after - scrolled) < 5, `${scrolled} -> ${after}`);
  await host.evaluate(() => { document.getElementById('screen').scrollTop = 0; });
  // play zone: host draws 250 m around themselves; everyone sees it
  check('host gets the zone sizes plus Anywhere', (await host.$$('.zone-sizes .zchip')).length === 6);
  check('Anywhere is chosen when there is no zone', await host.isVisible('#zoneOff.on'));
  check('ghost sees Anywhere before a zone is set', /Anywhere/.test(await ghost.textContent('.zone-pill')));
  await host.click('.zchip[data-r="250"]'); await sleep(800);
  const gz = Object.values(games)[0].zone;
  check('zone set around the host', gz && gz.r === 250 && Math.abs(gz.lat - 30.7701) < 0.001, JSON.stringify(gz));
  await sleep(3200);
  check('ghost sees the zone in the lobby', /Play zone: 250 m/.test(await ghost.textContent('.zone-pill')));
  check('host sees the chosen size', await host.isVisible('.zchip.on[data-r="250"]'));
  // custom rules: 2 min head start, fixed 5 min pings, shrinking zone
  check('host gets the rules box', await host.isVisible('#rulesBox'));
  await host.click('[data-rule="head"][data-v="2"]'); await sleep(700);
  await host.click('[data-rule="ping"][data-v="5"]'); await sleep(700);
  await host.check('#ruleShrink'); await sleep(700);
  const gr = Object.values(games)[0].rules;
  check('rules saved', gr && gr.head === 2 && gr.ping === 5 && gr.shrink === true, JSON.stringify(gr));
  await sleep(3200);
  const rp = await ghost.textContent('.rules-pill');
  check('ghost sees the rules', /2 min head start/.test(rp) && /every 5 min/.test(rp) && /shrinks/.test(rp), rp);
  check('hunter sense is off by default', !(await host.isChecked('#hunterSense')) && !(await ghost.$('.rules-pill:has-text("someone is close")')));
  await host.check('#hunterSense'); await sleep(3600);
  check('host turns on hunter sense', Object.values(games)[0].hunter_sense === true);
  check('ghost sees hunter sense is on', /someone is close/.test(await ghost.textContent('#screen')));
  await host.screenshot({ path: OUT + '/02c-lobby-rules.png', fullPage: true });
  await host.screenshot({ path: OUT + '/02b-lobby-zone.png' });
  await host.screenshot({ path: OUT + '/02-lobby-host.png' });
  await wide(host, '11-desktop-lobby.png');
  await host.click('#lStart'); const liveAt = Date.now(); await sleep(3500);
  check('host HUD live as HUNTER', (await host.textContent('.role')) === 'HUNTER');
  check('map buttons sit above the action buttons in a game', await host.evaluate(() => document.querySelector('.mapctl').classList.contains('live')));
  const hit = await host.evaluate(() => ['mcCompass', 'mcSat', 'mcLoc'].map((id) => { const r = document.getElementById(id).getBoundingClientRect(); const e = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!(e && e.closest('#' + id)); }));
  check('in a game the map buttons are not covered', hit.every(Boolean), JSON.stringify(hit));
  await host.click('#mcSat'); await sleep(400);
  check('satellite switches on during a game', (await ctl(host, 'type')) === 'satellite');
  await host.click('#mcSat');
  await host.click('#mcCompass'); await sleep(900);
  check('North up works during a game', (await ctl(host, 'bearing')) === '0' && (await host.getAttribute('#mcCompass', 'aria-pressed')) === 'true');
  await host.click('#mcCompass');
  check('map follows the player in a game', (await ctl(host, 'follow')) === '1');
  check('ghost HUD live as GHOST', (await ghost.textContent('.role')) === 'GHOST');
  check('head-start banner', /Hunters start in/.test(await ghost.textContent('.hud')));
  check('head start follows the rules (2 min)', /Hunters start in <b[^>]*>[12]:\d\d/.test(await ghost.innerHTML('.hud')));
  // the display can lag up to 1 s and rounds to whole seconds, so allow 2.5 s for it to move
  const c1 = await ghost.textContent('[data-t="head"]');
  await ghost.waitForFunction((v) => document.querySelector('[data-t="head"]').textContent !== v, c1, { timeout: 2500 }).catch(() => {});
  const c2 = await ghost.textContent('[data-t="head"]');
  check('countdown ticks every second', c1 !== c2, `${c1} -> ${c2}`);
  check('geolocation sent to server', calls.includes('update_location'));
  check('no zone warning while inside', !/Outside the play zone/.test(await ghost.textContent('.hud')));
  await ghost.context().setGeolocation({ latitude: 30.7790, longitude: 76.5759, accuracy: 10 }); // ~1 km north
  await sleep(6500);
  check('ghost warned outside the zone', /Outside the play zone/.test(await ghost.textContent('.hud')));
  await ghost.screenshot({ path: OUT + '/03b-outside-zone.png' });
  await ghost.context().setGeolocation({ latitude: 30.7712, longitude: 76.5771, accuracy: 10 });
  await sleep(6500);
  check('warning clears back inside', !/Outside the play zone/.test(await ghost.textContent('.hud')));
  await ghost.screenshot({ path: OUT + '/03-live-ghost.png' });
  // catch during head start
  await host.click('#gCatch'); await host.click('.picklist .pl'); await sleep(400);
  check('head-start catch blocked with message', /head start/.test(await host.textContent('#toast')));
  await host.click('#csClose').catch(() => {});
  // skip head start + force ping
  const g = Object.values(games)[0]; g.hunt_starts_at = new Date(Date.now() - 1000).toISOString(); g.next_ping_at = new Date(Date.now() - 1000).toISOString();
  await sleep(3800);
  check('ghost camera opens on ping', await ghost.isVisible('.cam'));
  check('zone shrank 20% at the ping', Object.values(games)[0].zone.r === 200, String(Object.values(games)[0].zone.r));
  check('ghost told the zone shrank', /zone shrank to 200 m/.test(await ghost.textContent('#toast')));
  const g0 = Object.values(games)[0];
  check('GPS-off ghost is in the ping snapshot as no_gps', g0.pings[0].snapshot.some((x) => x.no_gps && x.lat == null));
  check('hunter warned about GPS-off ghost', /No GPS from Kabir/.test(await host.textContent('.hud')));
  await host.screenshot({ path: OUT + '/04b-hunter-nogps.png' });
  await ghost.screenshot({ path: OUT + '/04-camera.png' });
  // headless has no camera -> fallback; use file picker
  const fallbackShown = await ghost.isVisible('#camPickWrap');
  if (fallbackShown) {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    await ghost.setInputFiles('#camPick', { name: 'a.png', mimeType: 'image/png', buffer: png });
  } else {
    await ghost.waitForFunction(() => document.querySelector('#camVideo').videoWidth > 0, null, { timeout: 5000 }).catch(() => {});
    await ghost.click('#camShoot');
  }
  await ghost.waitForSelector('#camSend:not([hidden])', { timeout: 5000 }).catch(() => {});
  await ghost.click('#camSend'); await sleep(500);
  check('photo hint uploaded', g.hints.some((h) => h.photo), fallbackShown ? 'file fallback' : 'live cam');
  await sleep(3500);
  check('hunter sees ping marker', (await host.$$('.mk.echo')).length >= 1);
  // arrow: points to the ghost's last ping spot, never to where the ghost is now
  // before the first catch, pings are only a rough 200 m area (the real server also moves the centre)
  check('hunter gets an arrow to the rough area before the first catch', await host.isVisible('.arrow') && /Riya's rough area/.test(await host.textContent('.arrow')));
  check('ping marker says the ghost is somewhere in 200 m', /~200 m area/.test(await host.textContent('.mk.echo')));
  check('rough area circle is drawn on the map', (await host.getAttribute('#hud', 'data-areas')) === '1');
  check('ghost has no arrow', !(await ghost.isVisible('.arrow')));
  const a1 = await host.textContent('#arrowInfo');
  check('arrow shows the distance to the ping spot (~170 m)', /^1[5-9]\d m/.test(a1), a1);
  check('arrow is aimed (map-relative without a compass)', (await host.getAttribute('.arrow', 'data-deg')) !== '' && /map/.test(a1));
  await ghost.context().setGeolocation({ latitude: 30.7760, longitude: 76.5800, accuracy: 10 }); await sleep(6500);
  const a2 = await host.textContent('#arrowInfo');
  check('arrow ignores where the ghost goes after the ping', a2.split(' · ')[0] === a1.split(' · ')[0], `${a1} -> ${a2}`);
  await ghost.context().setGeolocation({ latitude: 30.7712, longitude: 76.5771, accuracy: 10 });
  const d1 = await host.getAttribute('.arrow', 'data-deg');
  await host.evaluate(() => window.dispatchEvent(Object.assign(new Event('deviceorientation'), { alpha: 270, absolute: true })));
  await sleep(200);
  const d2 = await host.getAttribute('.arrow', 'data-deg');
  check('arrow turns with the phone compass', d1 !== d2 && !/map/.test(await host.textContent('#arrowInfo')), `${d1} -> ${d2}`);
  await host.screenshot({ path: OUT + '/05a-arrow.png' });
  await host.click('#gHints'); check('hunter sees photo hint', (await host.$$('.hints figure')).length === 1);
  await host.screenshot({ path: OUT + '/05-hunter-hints.png' }); await host.click('#hClose');
  await wide(host, '12-desktop-live-hunter.png');
  // powers: the ghost vanishes from the next ping; the host uses radar and sniff
  check('ghost has a Powers button', await ghost.isVisible('#gPowers'));
  await ghost.click('#gPowers');
  check('ghost sees ghost powers only', (await ghost.$$('[data-power="vanish"], [data-power="decoy"]')).length === 2 && !(await ghost.$('[data-power="radar"]')));
  await ghost.screenshot({ path: OUT + '/05b-powers.png' });
  await ghost.click('[data-power="vanish"]'); await sleep(3600);
  check('everyone hears Someone used Vanish', /Someone used Vanish/.test(await host.textContent('#toast')));
  check('who used it stays secret', !/Riya/.test(await host.textContent('#toast')));
  const gv = Object.values(games)[0];
  gv.next_ping_at = new Date(Date.now() - 1000).toISOString(); await sleep(5600);
  check('hunters told a ghost vanished', /vanished from this ping/.test(await host.textContent('#toast')));
  const riyaId = gp(gv).find((x) => x.name === 'Riya').id;
  check('vanished ghost is not in the ping and owes no hint', !gv.pings[0].snapshot.some((e) => e.id === riyaId) && !gv.hints.some((h) => h.player === riyaId && h.seq === gv.ping_seq));
  await ghost.click('#gPowers');
  check('Vanish shows as used', /Used/.test(await ghost.textContent('[data-power="vanish"]')));
  await ghost.click('#pwClose');
  await host.click('#gPowers'); await host.click('[data-power="radar"]'); await sleep(800);
  check('radar used once', gv.used.filter((u) => u.power === 'radar').length === 1);
  await host.click('#gPowers'); await host.click('[data-power="sniff"]'); await host.click('.picklist .pl[data-id="' + riyaId + '"]'); await sleep(3600);
  check('hunter sees hot/cold, no distance', /Sniffing\s*Riya/.test(await host.textContent('.hud')) && /Hot/.test(await host.textContent('.hud')) && !/\d+\s?m\b/.test(await host.textContent('.banner.sniff')));
  check('sniffed ghost is warned', /A hunter is sniffing you/.test(await ghost.textContent('.hud')));
  await host.screenshot({ path: OUT + '/05c-sniff.png' });
  // heartbeat: the ghost's phone beats when the hunter is near; nobody's position is shown
  check('no heartbeat while the hunter is far', !(await ghost.isVisible('.heartbeat')));
  await host.context().setGeolocation({ latitude: 30.77011, longitude: 76.5759, accuracy: 5 });
  await ghost.context().setGeolocation({ latitude: 30.7704, longitude: 76.5759, accuracy: 5 }); // ~33 m
  await sleep(6800);
  check('ghost feels a hunter nearby (50 m)', /A hunter is nearby/.test(await ghost.textContent('.heartbeat')) && !(await ghost.$('.heartbeat.fast')));
  check('the heartbeat vibrates the phone', (await ghost.evaluate(() => window.__buzz.length)) > 0);
  check('hunter sense: hunter sees Someone is close', await host.isVisible('#nearBadge'));
  check('the alert does not say which ghost', !/Riya/.test(await host.textContent('#nearBadge')));
  await ghost.context().setGeolocation({ latitude: 30.77019, longitude: 76.5759, accuracy: 5 }); // ~1 m
  await sleep(6800);
  check('heartbeat speeds up within 20 m', /very close/.test(await ghost.textContent('.heartbeat')) && !!(await ghost.$('.heartbeat.fast')));
  await ghost.screenshot({ path: OUT + '/05d-heartbeat.png' });
  await ghost.context().setGeolocation({ latitude: 30.7712, longitude: 76.5771, accuracy: 10 });
  await sleep(6800);
  check('heartbeat stops when the hunter is far again', !(await ghost.isVisible('.heartbeat')) && !(await host.isVisible('#nearBadge')));
  await sleep(Math.max(0, 21500 - (Date.now() - liveAt)));
  check('GPS-off ghost sees location warning', /Your location is off/.test(await dark.textContent('.hud')));
  await dark.screenshot({ path: OUT + '/04c-ghost-nogps.png' });
  // Kabir sends his hint from the camera fallback, then quits so Riya is the last ghost
  check('GPS-off ghost still gets the photo-hint camera', await dark.isVisible('.cam'));
  await dark.setInputFiles('#camPick', { name: 'b.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64') });
  await dark.waitForSelector('#camSend:not([hidden])'); await dark.click('#camSend'); await sleep(400);
  // a late friend can't join a running game but can watch it, 2 minutes behind
  const watcher = await mk(30.7705, 76.5765);
  await watcher.goto(URL); await watcher.fill('#pName', 'Dev'); await watcher.click('[data-av="scout"]'); await watcher.selectOption('#pYear', '2003'); await watcher.click('#pGo');
  await watcher.fill('#hCode', 'K7QX'); await watcher.click('#hJoin');
  await watcher.waitForSelector('#wWatch', { timeout: 5000 }).catch(() => {});
  check('joining a running game offers Watch instead', await watcher.isVisible('#wWatch'));
  const gw = Object.values(games)[0];
  const hostId = gp(gw).find((x) => x.name === 'Bhishu').id;
  gw.tracks.push({ player: riyaId, at: Date.now() - 180000, lat: 30.7650, lng: 76.5700 }, { player: hostId, at: Date.now() - 150000, lat: 30.7660, lng: 76.5710 });
  await watcher.click('#wWatch'); await watcher.waitForSelector('.hud .role', { timeout: 8000 }).catch(() => {}); await sleep(3500);
  check('watcher sees WATCHING and the 2-minute note', /WATCHING/.test(await watcher.textContent('.hud .role')) && /2 minutes ago/.test(await watcher.textContent('.hud')));
  check('watcher can not catch, use powers or get an arrow', !(await watcher.$('#gCatch')) && !(await watcher.$('#gPowers')) && !(await watcher.isVisible('.arrow')));
  const wl = await watcher.$$eval('.mk', (els) => els.map((e) => e.textContent));
  check('watcher sees hunter and ghost at their old spots only', wl.some((x) => /Riya · [23]m ago/.test(x)) && wl.some((x) => /Bhishu/.test(x)) && !wl.some((x) => /^You/.test(x)), wl.join(' | '));
  const watcherId = gp(gw).find((x) => x.name === 'Dev').id;
  check("watcher's location is never stored", !gw.locs[watcherId] && !(gw.tracks || []).some((t) => t.player === watcherId));
  await watcher.screenshot({ path: OUT + '/05e-watcher.png' });
  // team-only stickers while live: a ghost's sticker reaches ghosts, not hunters or watchers
  await sleep(3200);
  await ghost.click('#gStick'); await ghost.click('.st-btn[data-st="hiding"]'); await sleep(3600);
  check('ghost sticker reaches the other ghost', !!(await dark.$('.sticker-bubble[data-sticker="hiding"]')));
  check('hunters and watchers do not see ghost stickers', !(await host.$('.sticker-bubble[data-sticker="hiding"]')) && !(await watcher.$('.sticker-bubble[data-sticker="hiding"]')));
  await host.click('#gMenu');
  check('an uncaught hunter has no Sit out button', !(await host.$('#mSit')));
  await host.click('#mClose');
  await dark.click('#gMenu'); await dark.click('#mLeave'); await sleep(300);
  // catch, ghost rejects
  await host.click('#gCatch'); await host.click('.picklist .pl'); await sleep(3800);
  check('ghost gets confirm dialog', await ghost.isVisible('.confirm'));
  await ghost.screenshot({ path: OUT + '/06-confirm.png' });
  await ghost.click('#cNo'); await sleep(3800);
  check('hunter told about escape', /escaped/.test(await host.textContent('#toast')));
  // catch, ghost accepts -> game ends (last ghost)
  await host.click('#gCatch'); await host.click('.picklist .pl'); await sleep(3800);
  await ghost.click('#cYes'); await sleep(4000);
  check('host results: HUNTERS WIN', /HUNTERS WIN/.test(await host.textContent('#screen')));
  check('ghost results: HUNTERS WIN', /HUNTERS WIN/.test(await ghost.textContent('#screen')));
  check('Bloodhound title', /Bloodhound/.test(await host.textContent('#screen')));
  check('watcher sees the results too', /HUNTERS WIN/.test(await watcher.textContent('#screen')));
  check('watcher: no JS errors', watcher.errs.length === 0, watcher.errs.slice(0, 3).join(' | '));
  await host.screenshot({ path: OUT + '/07-results.png' });
  await wide(host, '13-desktop-results.png');
  // replay: paths play back on the map, then the results come back
  await ghost.click('#rReplay'); await ghost.waitForSelector('.replay');
  check('replay opens over the map', await ghost.isVisible('.replay') && !(await ghost.isVisible('#rMatch')));
  await ghost.waitForFunction(() => document.querySelectorAll('.mk').length >= 2, null, { timeout: 4000 }).catch(() => {});
  check('replay shows players on the map', (await ghost.$$('.mk')).length >= 2);
  const rc1 = await ghost.textContent('#rpClock'); await sleep(2500); const rc2 = await ghost.textContent('#rpClock');
  check('replay clock moves', rc1 !== rc2, `${rc1} -> ${rc2}`);
  await ghost.fill('#rpSeek', '1000'); await sleep(300);
  check('seeking to the end shows the catch', /caught Riya/.test(await ghost.textContent('#rpEvent')));
  check('replay draws paths', await ghost.evaluate(() => document.querySelectorAll('.maplibregl-canvas').length === 1));
  await ghost.screenshot({ path: OUT + '/07b-replay.png' });
  await ghost.click('#rpClose'); await sleep(300);
  check('closing the replay brings the results back', await ghost.isVisible('#rMatch') && !(await ghost.$('.replay')));
  // story card: 1080x1920 PNG with stats only
  await ghost.click('#rStory'); await ghost.waitForFunction(() => window.__shared, null, { timeout: 8000 }).catch(() => {});
  const sh = await ghost.evaluate(() => window.__shared);
  const storyUrl = await ghost.evaluate(() => window.__storyUrl);
  if (storyUrl) require('fs').writeFileSync(OUT + '/07c-story-card.png', Buffer.from(storyUrl.split(',')[1], 'base64'));
  check('story card is a 1080x1920 PNG', sh && sh.type === 'image/png' && sh.w === 1080 && sh.h === 1920, JSON.stringify(sh && { w: sh.w, h: sh.h, type: sh.type }));
  check('story card names the Last Ghost', sh && /Riya survived \d+ min as the Last Ghost/.test(sh.text), sh && sh.text);
  await host.click('#rStory'); await host.waitForFunction(() => window.__shared, null, { timeout: 8000 }).catch(() => {});
  const hs2 = await host.evaluate(() => window.__shared);
  check('hunter story card says Bloodhound', hs2 && /Bloodhound: \d+ catch/.test(hs2.text), hs2 && hs2.text);
  check('story text has no coordinates', !/\d+\.\d{3,}/.test((sh && sh.text) + (hs2 && hs2.text)));
  // rematch: the ghost starts one, the host joins it with one tap
  await ghost.click('#rMatch'); await ghost.waitForSelector('#lLeave');
  check('rematch starter becomes host of a new lobby', await ghost.isVisible('#lStart'));
  await sleep(5600);
  check('host is offered Join the rematch', /Join the rematch/.test(await host.textContent('#rMatch')));
  await host.click('#rMatch'); await host.waitForSelector('#lLeave'); await sleep(3500);
  check('both players in the rematch lobby', (await ghost.$$('.teams .pl')).length === 2);
  const rm = Object.values(games).find((x) => x.status === 'lobby' && gp(x).length === 2);
  check('rematch keeps mode, rules and the zone at its starting size', rm && rm.mode === 'endless' && rm.rules && rm.rules.ping === 5 && rm.zone && rm.zone.r === 250, rm && JSON.stringify({ mode: rm.mode, rules: rm.rules, r: rm.zone && rm.zone.r }));
  await ghost.click('#lLeave'); await host.click('#lLeave'); await sleep(300);
  // leave flow from a fresh lobby
  await host.click('#hHost'); await host.waitForSelector('#lLeave'); await host.click('#lLeave'); await sleep(300);
  check('lobby Leave calls leave_game', calls.includes('leave_game'));
  check('back home after leave', await host.isVisible('#hHost'));
  // reload resumes session
  const hp = await host.evaluate(() => localStorage.getItem('gr.session'));
  check('session cleared after leave', hp === null);
  for (const [n, p] of [['host', host], ['ghost', ghost], ['gps-off ghost', dark]]) check(`${n}: no JS errors`, p.errs.length === 0, p.errs.slice(0, 3).join(' | '));
  // global: last GPS spot is remembered (rounded) so the map opens there next time
  const lp = JSON.parse(await host.evaluate(() => localStorage.getItem('gr.lastpos')) || 'null');
  check('last position remembered, rounded', lp && Math.abs(lp[0] - 76.576) < 0.002 && Math.abs(lp[1] - 30.770) < 0.002, JSON.stringify(lp));
  // global: a phone in London can host a game too
  const london = await mk(51.5074, -0.1278);
  await london.goto(URL); await london.fill('#pName', 'Ollie'); await london.click('[data-av="scout"]'); await london.selectOption('#pYear', '2000'); await london.click('#pGo');
  await london.click('#hHost'); await london.waitForSelector('.codebox');
  check('London phone hosts a lobby', await london.isVisible('#lStart'));
  check('1-hour lobby has no separate game-length rule', !/Game length/.test(await london.textContent('#rulesBox')));
  // invite link: a brand-new friend opens ?join=CODE, makes a profile and lands in the lobby
  const lcode = (await london.textContent('.codebox b')).trim();
  const friend = await mk(51.508, -0.128);
  await friend.goto(URL + '?join=' + lcode); await friend.waitForSelector('#pGo');
  check('invite link greets the friend', new RegExp('invited to hunt ' + lcode).test(await friend.textContent('#screen')));
  await friend.fill('#pName', 'Zoe'); await friend.click('[data-av="ghost"]'); await friend.selectOption('#pYear', '2000'); await friend.click('#pGo');
  await friend.waitForSelector('#lLeave');
  check('invite link lands in that lobby', (await friend.textContent('.codebox b')).trim() === lcode);
  check('invite code removed from the address bar', (await friend.evaluate(() => location.search)) === '');
  check('friend: no JS errors', friend.errs.length === 0, friend.errs.slice(0, 3).join(' | '));
  // losing the connection shows one quiet pill, not a toast every 3 s
  await london.route(/rpc\/get_state/, (r) => r.abort());
  await sleep(6500);
  check('offline shows Reconnecting', await london.isVisible('#net'));
  check('offline does not spam toasts', !/internet/i.test((await london.textContent('#toast')) || ''));
  await london.unroute(/rpc\/get_state/); await sleep(3500);
  check('Reconnecting clears when back online', !(await london.isVisible('#net')));
  // an iPhone in a Safari tab can't get web push: show how to add Ghostrun to the Home Screen
  const iphone = await mk(40.7128, -74.006, 'iPhone 13');
  await iphone.goto(URL); await iphone.fill('#pName', 'Maya'); await iphone.click('[data-av="spotter"]'); await iphone.selectOption('#pYear', '2001'); await iphone.click('#pGo');
  await iphone.click('#hHost'); await iphone.waitForSelector('.codebox');
  check('iPhone tab gets the Add to Home Screen hint', /Add to Home Screen/.test(await iphone.textContent('#alertsBox')));
  check('iPhone phone: no JS errors', iphone.errs.length === 0, iphone.errs.slice(0, 3).join(' | '));
  check('London phone: no JS errors', london.errs.length === 0, london.errs.slice(0, 3).join(' | '));
  // delete my data: leaves the game and wipes everything Ghostrun keeps on the phone
  await iphone.click('#lLeave'); await iphone.waitForSelector('#hEdit'); await iphone.click('#hEdit'); await iphone.waitForSelector('#pForget');
  iphone.once('dialog', (d) => d.accept()); await iphone.click('#pForget'); await sleep(400);
  check('Delete my data wipes the phone', await iphone.evaluate(() => !Object.keys(localStorage).some((k) => k.startsWith('gr.'))));
  check('Delete my data goes back to an empty profile', (await iphone.inputValue('#pName')) === '' && !(await iphone.$('#pForget')));
  check('iPhone phone: still no JS errors', iphone.errs.length === 0, iphone.errs.slice(0, 3).join(' | '));
  // legal pages: linked from the app, readable at phone width, contact filled in
  await london.evaluate(() => localStorage.removeItem('gr.session'));
  await london.goto(URL); await london.waitForSelector('.legal a[href="/privacy"]');
  await london.click('.legal a[href="/privacy"]'); await london.waitForSelector('h1');
  check('Privacy page opens from home', /Privacy Policy/.test(await london.textContent('h1')));
  check('Privacy page has a contact email', /mailto:[^%]+@/.test(await london.content()));
  check('Privacy page fits phone width', await london.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await london.screenshot({ path: OUT + '/08-privacy.png', fullPage: true });
  await london.click('footer a[href="/terms"]'); await london.waitForSelector('h1');
  check('Terms page opens from Privacy', /Terms & Conditions/.test(await london.textContent('h1')));
  check('Terms page fits phone width', await london.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await london.screenshot({ path: OUT + '/09-terms.png', fullPage: true });
  // horizontal overflow at phone width
  check('no horizontal scroll', await host.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  console.log(results.join('\n'));
  await browser.close();
})().catch((e) => { console.log(results.join('\n')); console.error(e); process.exit(1); });
