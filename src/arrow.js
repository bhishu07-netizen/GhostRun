// Hunter's arrow: points from the hunter to a ghost's LAST PING spot (never a live position;
// hunters' phones never receive one). Uses the phone's compass when it has one, otherwise it
// points relative to the map. Tap it to switch between ghosts. No hot/cold, no live distance.

let el = null, targets = [], pick = null, me = null, mapBearing = 0, heading = null, shown = 0, listening = 0;

const rad = (d) => (d * Math.PI) / 180;
function bearingTo(a, b) { // [lng, lat] -> degrees from north
  const y = Math.sin(rad(b[0] - a[0])) * Math.cos(rad(b[1]));
  const x = Math.cos(rad(a[1])) * Math.sin(rad(b[1])) - Math.sin(rad(a[1])) * Math.cos(rad(b[1])) * Math.cos(rad(b[0] - a[0]));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}
function distM(a, b) {
  const h = Math.sin(rad(b[1] - a[1]) / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(rad(b[0] - a[0]) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}
const fmtDist = (m) => (m < 1000 ? `${Math.round(m / 5) * 5} m` : `${(m / 1000).toFixed(1)} km`);

function screenAngle() { return (screen.orientation && screen.orientation.angle) || window.orientation || 0; }
function onOrient(e) {
  let h = null;
  if (typeof e.webkitCompassHeading === 'number') h = e.webkitCompassHeading; // iPhone
  else if (e.absolute && typeof e.alpha === 'number') h = 360 - e.alpha; // Android
  if (h == null) return;
  heading = (h + screenAngle() + 360) % 360;
  draw();
}
function listen() {
  if (listening) return;
  listening = Date.now();
  setTimeout(draw, 1600);
  if ('ondeviceorientationabsolute' in window) window.addEventListener('deviceorientationabsolute', onOrient);
  window.addEventListener('deviceorientation', onOrient);
}
// iPhones only send compass readings after a tap asks for them, so offer the button when none came
const needsAsk = () => typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function'
  && heading == null && listening && Date.now() - listening > 1500;

function build() {
  el = document.createElement('div');
  el.className = 'arrow';
  el.innerHTML = `<button class="arrow-dial" id="arrowDial" aria-label="Arrow to the last ping. Tap to switch ghost.">
      <svg viewBox="0 0 64 64" width="56" height="56" aria-hidden="true"><path class="arrow-needle" d="M32 6 L46 46 L32 38 L18 46 Z"/></svg>
    </button>
    <div class="arrow-label"><b id="arrowName"></b><span id="arrowInfo"></span><button class="arrow-compass" id="arrowCompass" hidden>Use compass</button></div>`;
  document.body.append(el);
  el.querySelector('#arrowDial').onclick = () => {
    if (targets.length > 1) { const i = targets.findIndex((t) => t.id === pick); pick = targets[(i + 1) % targets.length].id; }
    if (needsAsk()) askCompass();
    draw();
  };
  el.querySelector('#arrowCompass').onclick = askCompass;
}
async function askCompass() {
  try { await DeviceOrientationEvent.requestPermission(); } catch { /* stays map-relative */ }
  draw();
}

function draw() {
  if (!el) return;
  const tg = targets.find((t) => t.id === pick) || targets[0];
  el.hidden = !tg;
  if (!tg) return;
  pick = tg.id;
  const name = el.querySelector('#arrowName'), info = el.querySelector('#arrowInfo');
  name.textContent = tg.r ? `${tg.name}'s rough area` : `${tg.name}'s last ping`;
  const ago = Math.max(0, Math.round((Date.now() - tg.at) / 60000));
  if (!me) { info.textContent = `${ago} min ago · waiting for your GPS`; el.dataset.deg = ''; return; }
  const want = bearingTo(me, [tg.lng, tg.lat]) - (heading ?? mapBearing);
  // turn the short way round so the needle never spins a full circle
  const delta = ((want - shown) % 360 + 540) % 360 - 180;
  shown += delta;
  el.querySelector('svg').style.transform = `rotate(${shown}deg)`;
  el.dataset.deg = String(Math.round(((want % 360) + 360) % 360));
  info.textContent = `${tg.r ? `${fmtDist(distM(me, [tg.lng, tg.lat]))} to the middle (±${tg.r} m)` : fmtDist(distM(me, [tg.lng, tg.lat]))} · ${ago} min ago${heading == null ? ' · map' : ''}`;
  el.querySelector('#arrowCompass').hidden = !needsAsk();
}

// targets: [{ id, name, lat, lng, at (ms), r (metres, only for a rough area before the first catch) }] newest ping spot per ghost, already filtered by the caller
export function setArrowTargets(list) {
  if (!el) build();
  listen();
  targets = list;
  draw();
}
export function setArrowPos(pos) { me = pos ? [pos[0], pos[1]] : null; draw(); }
export function setArrowMapBearing(b) { mapBearing = b || 0; if (heading == null) draw(); }
export function hideArrow() { targets = []; pick = null; if (el) el.hidden = true; }
