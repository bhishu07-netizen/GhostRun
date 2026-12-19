# How Ghostrun works

A teardown of the whole system: what runs where, how a game moves from lobby to results, and why each piece is built the way it is.

## 1. Architecture

```
 Phone (browser)                         Supabase Postgres
 ───────────────                         ─────────────────
 index.html + Vite bundle                 10 tables, RLS on, no policies
   main.js   screens + game loop   ──►    11+1 SECURITY DEFINER RPCs
   api.js    fetch /rest/v1/rpc/*  ◄──    _tick() advances the game clock
   lazyMap.js loads the map after the first screen
   map.js    MapLibre + pastel style (own chunk)
   mapControls.js  compass, satellite, centre-on-me
   camera.js / replay.js  loaded on demand
   powers.js, heartbeat.js, arrow.js, stickers.js
        │
        ├─► OpenFreeMap vector tiles (map)
        └─► Esri World Imagery tiles (only while Satellite is on)
```

- **No server code of its own.** The app is static files on Vercel. All game rules live in Postgres functions (`supabase/migrations/`).
- **The browser can't read the tables directly.** RLS is enabled with no policies, and table privileges are revoked from `anon`. The only way in is through the public RPC functions, which run as `SECURITY DEFINER` and decide what each player may see.
- **No websockets.** Each phone calls `get_state` every 3 s, and that call runs `_tick`, which fires pings, applies hint penalties and ends the game when time runs out. A **pg_cron job (`ghostrun-tick`, every 30 s)** also runs `_tick_all()`, so the game clock keeps moving and old games are cleaned up even when no phone is open.

## 2. Identity

There are no accounts. `create_game` and `join_game` return `{player_id, secret}`. The server stores only `sha256(secret)`. The phone keeps both values in `localStorage` (`gr.session`) and sends them with every call. `_auth()` checks the hash and updates `last_seen`.

The profile (name, avatar, birth year) stays on the phone (`gr.profile`). The server only receives `p_age_ok` (18 or older). **Delete my data from this phone** on the profile screen leaves any game and removes every `gr.*` key.

## 3. Data model

| Table | What it holds | Lifetime |
|---|---|---|
| `games` | code, mode, status `lobby → live → ended`, timers (`hunt_starts_at`, `ends_at`, `next_ping_at`), `ping_seq`, `catches`, `winner` | deleted 24 h after creation (cleanup runs inside `create_game`) |
| `players` | name, avatar, team, `alive`, `caught_by`, `secret_hash` | with its game |
| `locations` | one row per player: latest lat/lng/accuracy | only while the game is live; wiped by `_end` |
| `pings` | each ping's ghost-position `snapshot` (`kind`: `ping` or `penalty`) | snapshots blanked at game end |
| `hints` | photo hint due per ghost per ping: `deadline`, `photo` (JPEG data URL), `penalized` | wiped at game end |
| `catches` | hunter's claim on a ghost: `pending → confirmed / rejected` | with its game |
| `powers_used` | one row per player per power used: when, the sniff target, the decoy spot until it's used | the decoy spot is wiped when used and at game end; rows go with the game |
| `tracks` | one point per player about every 10 s during a live game (lat, lng, time) for the match replay | deleted 24 h after recording, or with the player if they leave early |
| `stickers` | one row per sticker sent: player, sticker name (6 allowed), channel (`hunter`, `ghost`, `spectator` or `all`), time | shown for 2 min; goes with the game |
| `push_subs` | a device's push subscription (endpoint and keys) linked to a player and game | deleted when the game ends or the player leaves |
| `push_outbox` | alerts waiting to be sent, one row per device | deleted as they're sent; dropped after 10 minutes |

## 4. Game lifecycle

**Lobby.** The host is a hunter; everyone who joins starts as a ghost. A player can switch their own team; the host can move anyone. Max 12 players. Codes are 4 characters from an alphabet without 0/O/1/I.

**Start** (`start_game`, host only, needs at least 1 hunter and 1 ghost):
- Head start: 1 min in Quick; in the other modes 5 min, or 2/10 min if the host changed it. Hunters can't report catches during it.
- `ends_at`: Quick is 15 min, 1 hour is 60 min, Endless has none.
- `start_players` is frozen and sets the ping ladder.

**Rough pings until the first catch** (`_snapshot`): while `games.catches = 0`, each ghost's spot in a ping, penalty or zone snapshot is moved a random distance (up to 200 m) in a random direction and sent with `vague: true, r: 200`. Hunters see a circle, the arrow says "rough area". From the first confirmed catch on, snapshots are exact.

**Ping ladder** (`_interval_min`): base 15 / 20 / 25 min for ≤5 / 6–7 / 8+ players at start, minus 5 min per catch, never below 5 min. Quick mode has no pings.

**Each `_tick`** (runs on every `get_state`):
1. No ghosts left → hunters win.
2. Past `ends_at` → ghosts win.
3. Past `next_ping_at` → `ping_seq++`, snapshot **every** ghost (last known position plus `at`; `no_gps: true` with no coordinates if their location is missing or older than 2 min), give each ghost a hint with a 60 s deadline, schedule the next ping.
4. A hint whose deadline passed without a photo → a **penalty ping** that shows only that ghost's position.

**Catching.** A hunter calls `report_catch`. The ghost sees a "did they tag you?" dialog (`catch_request` in their state) and answers through `respond_catch`. On yes (`_apply_catch`):
- the ghost becomes a hunter (`alive=false`, `caught_by`);
- `catches++`, which shortens the ping interval, and the ping timer restarts;
- their open hints are cancelled;
- `_tick` runs, so the last catch ends the game right away.

On no, the hunter gets an "escaped" toast and must wait 30 s before claiming the same ghost again.

**Custom rules** (`set_rules`, host only, lobby only; Quick mode keeps its fixed rules):
- **Head start:** 2, 5 or 10 minutes.
- **Pings:** Auto (the ladder above) or a fixed gap of 5, 10, 15 or 20 minutes, which ignores catches (`_interval_min` prefers it).
- **Shrinking zone (only with a play zone):** at every ping, the zone gets 20% smaller, never below 100 m. Everyone gets an alert ("The zone is shrinking") and a toast.
- **Defaults:** `null` means "use the default", so games without custom rules behave exactly as before.

**Play zone** (`set_zone`, host only, lobby only):
- **Setting it:** the host taps a size (250 m, 500 m, 1 km, 2 km or 5 km), and the zone becomes a circle around where they're standing. **Anywhere** (the default) means no zone. The circle is drawn on every player's map.
- **What counts as outside:** being further from the centre than the radius plus the GPS accuracy (at least 20 m). This stops wobble at the edge from counting.
- **On leaving the zone:** a ghost gets an alert ("You left the play zone"), and the app shows a banner with a 30-second countdown.
- **The penalty:** after the head start, a ghost who stays out 30 seconds is revealed to hunters as a `zone` ping. It repeats at most once a minute while they stay out, and hunters get a toast and alert, and a "left the zone" marker.
- **Server:** `_zone_check` runs inside `_tick`, and `players.out_since` tracks when each ghost left.

**Powers** (`use_power`, `set_powers`, table `powers_used`):
- **Once each:** every player can use each power once per game, enforced by the table's primary key `(player_id, power)`. A ghost who is caught and becomes a hunter can still use the hunter powers once each.
- **Ghost powers:**
  - **Decoy:** the ghost taps a spot 150–300 m from their real fix, and the server checks the distance. At the next scheduled ping, `_tick` puts that spot in the ghost's snapshot entry. The picked spot is wiped once used and at game end.
  - **Vanish:** at the next ping, the ghost's entry is replaced by `{vanished: true}`, so hunters only learn that someone vanished. That ghost owes no photo hint for that ping.
- **Hunter powers** (only after the head start):
  - **Radar scan:** writes a `radar` ping with a 250 m circle per ghost. The centre is moved a random distance (up to 250 m) in a random direction, so only the centre is ever sent and the real spot is somewhere inside. Ghosts' "last seen" ignores radar pings.
  - **Sniff:** for 30 s, `get_state` gives that hunter `burning` / `hot` / `warm` / `cold` for one ghost (under 50 / 150 / 400 m), never a distance. The ghost gets `sniffed_until` and an alert.
- **Announcements:** every use pushes "Someone used <power>!" to the whole game, and `power_events` (power and time only, no player) drives the in-app toast.
- **Quick mode:** powers are off by default (`games.powers`), and the host can turn them on in the lobby. Ghost powers need pings, so in Quick mode only the hunter powers can be used. The other modes always have powers.

**Arrow to the last ping** (`src/arrow.js`, client only):
- Hunters get a compass arrow to each ghost's **newest ping spot**: the same spot their map already shows, taken from `get_state.pings` (radar circles are skipped). The server never sends hunters a live ghost position, so the arrow can't point to one. After a Decoy it points to the decoy spot, and after a Vanish it keeps the older spot.
- It shows the distance to that spot and how old it is, with no hot/cold. Tap it to switch ghosts.
- With a compass (`deviceorientationabsolute` on Android, `webkitCompassHeading` on iPhone after a "Use compass" tap) it points relative to the phone. Without one it points relative to the map.

**Heartbeat** (`_buzz`, `set_hunter_sense`, column `games.hunter_sense`):
- **Ghosts:** after the head start, `get_state` gives each ghost `heartbeat`: 2 if a hunter is within 20 m, 1 if within 50 m, else 0. Only fixes from the last 60 s count. The server works out the distance; the ghost's phone only ever gets the level, never a hunter's position or a distance.
- **On the phone** (`src/heartbeat.js`): level 1 buzzes a slow lub-dub, level 2 a fast one, only while the page is on screen. A beating heart badge shows on every phone. Phones that can't vibrate (iPhone) also play a soft thump through WebAudio, once the player has tapped the screen.
- **Hunter sense** (off by default): the host can turn it on in the lobby. Hunters then get `someone_near: true` when any ghost is within 50 m, with no name, direction or distance.
- **Standing still:** a phone that doesn't move may stop reporting fixes, so the app re-sends the last fix every 15 s while it is under 90 s old.

**Match replay and story card** (`get_replay`, table `tracks`, `src/replay.js`):
- **Recording:** `update_location` (which now rejects out-of-range or NaN coordinates) also writes one `tracks` point per player at most every 10 s, only while the game is live.
- **Who sees it:** `get_replay` only works once the game has ended, and only with that game's player secret. It returns each remaining player's path as `[seconds from start, lat, lng]` (thinned to about 300 points), their starting team, when and by whom they were caught, and their catch count.
- **Deleting:** `_tick_all` deletes points older than 24 h, and the game's own 24 h cleanup removes the rest. A player who leaves before the end is deleted, and their path with them.
- **Playback:** about 25 s, with a seek bar. Paths turn pink when a ghost is caught, and catches show as events.
- **Story card:** drawn on a 1080x1920 canvas on the phone with stats only: winner, players, minutes, catches, your headline ("survived 47 min as the Last Ghost", "Bloodhound: 3 catches") and up to two highlights. It never shows a path or a map. It is shared through the share sheet, or downloaded where sharing files isn't supported.

**Catching up close.** If both the hunter's and the ghost's phones sent a fix in the last minute, `report_catch` requires them to be within 60 m plus both GPS accuracies (each capped at 50 m). Otherwise it says how far apart they are. Without fresh fixes the catch goes through as before, and the ghost still confirms it.

**Invites and rematch.**
- **Invite link:** "Invite friends" shares `/?join=CODE`. A friend who opens it makes a profile if needed, then lands straight in that lobby, and the code is removed from the address bar.
- **Rematch:** after a game, the results screen offers **Rematch with the same group**. The first player to tap it creates a new lobby with the same mode, rules and play zone (at its starting size, `zone_start_r`) and becomes host. Everyone else sees **Join the rematch (CODE)**, because results keep polling every 5 s.

**Coming back to the app.** When the page becomes visible again, for example after tapping a ping alert, it polls straight away and restarts GPS so a fresh fix is sent at once. A lost connection shows a single "Reconnecting…" pill instead of a toast every 3 seconds.

**Leaving** (`leave_game`): the player is deleted. If they were host, the earliest remaining player becomes host, and a lobby with nobody left is deleted. In a live game, no hunters left means ghosts win, and no ghosts left means hunters win.

**End.** `_end` sets the winner, deletes all locations and photo hints, and blanks every ping snapshot. The results screen works out the awards on the phone: **Last Ghost** for every survivor, **Bloodhound** for the hunter with the most catches.

## 5. Who sees what (`get_state`)

| | Hunter | Ghost | Watcher |
|---|---|---|---|
| Players list (names, teams, caught) | ✅ | ✅ | ✅ |
| Live position of own teammates (fresh within 2 min) | ✅ hunters | ✅ ghosts | ❌ |
| Ghost positions | only via the last 6 pings/penalty/zone snapshots | ❌ | ❌ |
| Everyone's position **2 minutes ago** (`spectate`, newest track point older than 2 min) | ❌ | ❌ | ✅ |
| The play zone | ✅ | ✅ | ✅ |
| Each ghost's GPS freshness (`ghost_gps`, after head start) | ✅ | ❌ | ❌ |
| Photo hints | ✅ (incremental via `p_photos_since`) | ❌ | ❌ |
| Own catch claims (last 2 min) | ✅ | — | — |
| "Hunters last saw you" + due hint + pending catch | — | ✅ | — |
| Stickers (last 2 min, max 20) | hunter channel | ghost channel | spectator channel |

A hunter's live position is never sent to ghosts.

**Watchers (spectators).** `watch_game(code, name, avatar, age_ok)` adds a player with team `spectator` to a **live** game (a lobby says "Join it instead", an ended game is refused, max 8 watchers). The client offers it when `join_game` says the game already started. A caught hunter can call `sit_out` to become a watcher, as long as another hunter is left; their location and pending catch claims are deleted. Watchers never send or store a location (`update_location` returns early), can't catch, use powers or confirm catches, and are not counted as hunters or ghosts for win conditions. `set_team` only accepts `hunter` or `ghost`, so nobody can switch themselves into or out of watching through it. The 2-minute delay is the trade-off: a watcher could still relay old positions to a team, which the Terms forbid.

**Stickers.** `send_sticker(name)` accepts one of `isee, run, gg, out, hiding, timesup` (no free text). Rate limits: one per 3 s and 10 per minute per player. The channel is the sender's team while the game is live, and `all` in the lobby and after the end. The client shows new ones as bubbles for about 4 s; on the first poll existing stickers are only marked as seen.

## 6. Client internals (`src/`)

- **`main.js`**: one file holds every screen. `renderProfile → renderHome → (poll loop) renderLobby / renderLive / renderResults`. Each poll replaces the whole screen with `innerHTML` built from the new state, with every value escaped by `esc()`. `detectEvents(prev, next)` compares two states to trigger the caught splash, the ping buzz and the "escaped" toast. A 1 s ticker updates the `[data-t]` countdowns between polls. `clockOffset` corrects for a wrong phone clock using the server's `now`.
- **`map.js`**: MapLibre with a globe projection and no area limit, so it works anywhere. On the menus it opens close in (zoom 17, like a maps app) over the player's last known spot (`gr.lastpos`, rounded to about 100 m, stored only on the phone). If location is already allowed, it quietly moves there without a permission prompt; the first "Let's play" tap asks for it. Until it knows where the player is, it opens on Chandigarh University, never on a far-off globe. Buildings rise the first time the map is zoomed in close enough to see them. `setMapType('pastel' | 'satellite')` switches the picture, and `lockNorth` keeps north at the top. `avatarMarker` is an HTML marker with a coloured ring. `circle()` draws the GPS accuracy halo.
- **`mapControls.js`**: three buttons in the corner, shown on the home screen and during a game. **Compass** switches between *North up* (north always at the top, rotation turned off) and *Default* (turn the map with two fingers); the needle follows the map's bearing. **Satellite** swaps the pastel drawing for Esri photos, keeping the names on top in white. **Centre on me** flies to the player (asking for location if needed) and, during a game, keeps following them until they drag the map away. Choices are remembered on the phone (`gr.northup`, `gr.maptype`). On menu screens the map is padded so the player's spot sits above the card, not behind it. The buttons also expose their state as `data-*` attributes, which the tests read.
- **Fast loading:**
  - **Instant first screen:** `index.html` has an inline splash (logo plus "Loading…") that shows before any script runs.
  - **Small first bundle:** the first script (`main`, about 47 KB, 17 KB gzipped) holds the menus and the game rules UI and draws the profile/home screen at once.
  - **The map loads after:** MapLibre with `map.js`, `pastelStyle.js` and `mapControls.js` (about 950 KB) is fetched once the first screen is up. `lazyMap.js` hands out a stand-in `map` that queues calls until the real map exists. Game screens (`enterGame`) wait for the map before drawing.
  - **Code fetched only when needed:** `camera.js` and `replay.js` load on demand; ghosts fetch the camera as soon as a game is live, so it opens fast at a ping.
  - **Smaller images:** the UI logo is a 6 KB `logo-176.png`, and the other icons were shrunk to 256 colours (about 85% smaller).
  - **Caching:** fonts are separate files, never inlined into the CSS. Vercel caches the hashed `/assets/*` for a year (`immutable`), and `/a`, `/e` and `/icons` for a day.
  - No signup: a name, an avatar and a birth year are all it takes.
- **`pastelStyle.js`**: a hand-written MapLibre style over OpenFreeMap tiles, plus a hidden satellite layer.
- **`camera.js`**: live back camera through `getUserMedia`, falling back to an `<input capture>` picker. The frame is redrawn on a canvas at no more than 720 px and JPEG quality is lowered until the image is under ~380 KB (the server limit is 400 000 characters).
- **GPS**: `watchPosition` with high accuracy, sent at most every 5 s. A Wake Lock keeps the screen on during play.

## 7. Security & privacy posture

- **CSP** in `vercel.json`: scripts from self only; connections only to OpenFreeMap, Esri (satellite tiles) and the project's Supabase URL; framing blocked.
- **Publishable key** in `api.js`: safe to ship, because it can only call the RPCs above.
- **Server-side checks**: inputs are validated in SQL (mode and team via CHECK constraints, avatar whitelist, JPEG-only photos, 20-character names).

## 8. GPS honesty

A ghost can't hide by turning location off:
- Hunters get a yellow banner listing every ghost whose GPS has been silent for more than 2 minutes (or never arrived).
- Ping markers show how old the position is (when the ghost was really there), not when the ping fired.
- The ghost gets a banner of their own as soon as location is denied, or after 60 s without a fix.
- No-GPS ghosts still get the photo-hint camera, and missing it still triggers a penalty.

## 9. Alerts (web push)

A website can't track location in the background. Instead, ghosts can lock their phone and get woken up in time for each ping.

- **Turning on alerts (`src/push.js`, `public/sw.js`).** In the lobby or the game menu, a player taps **Turn on alerts**. The browser asks permission and subscribes to its push service with the public VAPID key from `.env`. `save_push` stores the subscription against the player's current game, and the app re-links the device to every game it joins. On iPhone, web push only works from the Home Screen app, so a Safari tab shows an "Add to Home Screen" hint instead.
- **Queueing.** Game events call `_notify()`, which writes one row per subscribed device into `push_outbox`, all in English:
  - start: "The hunt is on!";
  - head start over: "Go hunt!" / "Hunters are coming";
  - about a minute before a ping, to ghosts only: "Ping in 1 minute";
  - at the ping: "Ping! Send your photo hint";
  - catch claimed: "X says they caught you";
  - catch rejected: "X says they escaped";
  - end: "Hunters win!" / "Ghosts win!".
- **Sending.** An `AFTER INSERT` trigger on `push_outbox` calls the `send-push` Edge Function through `pg_net`, and the 30-second cron job calls it again as a safety net. The function:
  - checks the shared hook secret;
  - reads the VAPID keys from Supabase Vault through `_push_config()`, which only the service role can call;
  - claims and deletes the queued rows, then sends them;
  - forgets subscriptions the push service reports as gone (404/410).
- **Privacy.** Payloads are encrypted end to end, so the push service can't read them. Subscriptions are deleted when the game ends, and queued alerts older than 10 minutes are dropped.

## 10. Known limits

- **Catches are on the honour system.** The tagged ghost confirms their own catch.
- **Host transfer is arbitrary on a tie.** If two players joined in the same instant, which one becomes host is not defined.

## 11. Testing

- `npm run build && npx vite preview --port 4173 &` then `npm run test:e2e`: two simulated phones play a full Endless game against an in-memory copy of the server rules. It covers profile and age gate, lobby, head start, ping, photo hint, rejected and confirmed catch, results, leave, a third phone with location denied (hunter + ghost warnings, still gets photo hint), powers (Vanish, Radar, Sniff), the heartbeat (slow, fast, stops) and hunter sense, the match replay and story card, the arrow to the last ping (stays on the ping spot, turns with the compass), fast loading (small first script, profile screen shows while the map is held back), stickers (picker has no text box, lobby sticker reaches everyone, rate limit, live stickers stay on the team), watching (a late joiner is offered Watch, sees WATCHING with 2-minute-old spots, has no catch/powers/arrow, never stores a location, sees the results), JS errors, last-position memory, a phone in London hosting a game, alerts, the play zone (setting it, warning outside, clearing back inside), custom rules (saved, shown to players, 2-minute head start) the zone shrinking at a ping, rematch, invite links, the Reconnecting pill, the map buttons (satellite, North up, centre on me, following during a game), and phone-width overflow. 116 checks.
- The server functions were play-tested inside rolled-back transactions on the live database: auth, guards, pings, penalties, catches, win conditions, data wiping, the hardening fixes, no-GPS snapshots and cron-driven pings and time-up.
