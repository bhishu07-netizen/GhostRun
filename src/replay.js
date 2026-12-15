// Match replay (everyone's path, played back in about 25 seconds on the map) and the
// Instagram story card (1080x1920, stats only, never a path or a place).
import { avatarMarker } from './map.js';

const COLORS = { hunter: '#EC4899', ghost: '#818CF8' };
const PLAY_MS = 25000;
const ms = (iso) => +new Date(iso);
const mins = (a, b) => Math.max(0, Math.round((b - a) / 60000));
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : (w.endsWith('h') ? 'es' : 's')}`;

// ---------------------------------------------------------------- stats & titles
export function replayStats(data) {
  const start = ms(data.started_at), end = ms(data.ended_at);
  const ps = data.players.map((p) => {
    const wasGhost = p.start_team === 'ghost';
    const out = p.caught_at ? ms(p.caught_at) : end;
    return { ...p, wasGhost, survived: wasGhost ? mins(start, out) : 0, catches: +p.catches || 0, never: wasGhost && !p.caught_at };
  });
  const ghosts = ps.filter((p) => p.wasGhost);
  // Last Ghost: everyone never caught; if every ghost was caught, the one caught last
  let last = ghosts.filter((p) => p.never);
  if (!last.length && ghosts.length) last = [ghosts.reduce((a, b) => (ms(b.caught_at) > ms(a.caught_at) ? b : a))];
  const top = ps.filter((p) => p.catches > 0).sort((a, b) => b.catches - a.catches)[0] || null;
  return { players: ps, lastIds: new Set(last.map((p) => p.id)), top, minutes: mins(start, end), catches: ps.reduce((n, p) => n + p.catches, 0) };
}

export function headlineFor(st, p) {
  if (!p) return '';
  if (st.lastIds.has(p.id)) return `${p.name} survived ${p.survived} min as the Last Ghost`;
  if (st.top && st.top.id === p.id) return `Bloodhound: ${plural(p.catches, 'catch')}`;
  if (p.wasGhost && p.catches) return `${p.name} survived ${p.survived} min, then caught ${p.catches}`;
  if (p.wasGhost) return `${p.name} survived ${p.survived} min as a ghost`;
  return p.catches ? `${p.name} caught ${plural(p.catches, 'ghost')}` : `${p.name} hunted for ${st.minutes} min`;
}

// ---------------------------------------------------------------- replay on the map
function posAt(path, t) {
  if (!path.length || t < path[0][0]) return null;
  let lo = 0, hi = path.length - 1;
  if (t >= path[hi][0]) return { i: hi, ll: [path[hi][2], path[hi][1]] };
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (path[mid][0] <= t) lo = mid; else hi = mid; }
  const a = path[lo], b = path[hi], f = b[0] === a[0] ? 0 : (t - a[0]) / (b[0] - a[0]);
  return { i: lo, ll: [a[2] + (b[2] - a[2]) * f, a[1] + (b[1] - a[1]) * f] };
}

export function playReplay({ map, data, onClose }) {
  const start = ms(data.started_at);
  const total = Math.max(1, (ms(data.ended_at) - start) / 1000);
  const people = data.players.filter((p) => p.path && p.path.length).map((p) => ({
    ...p, caughtT: p.caught_at ? (ms(p.caught_at) - start) / 1000 : Infinity,
    marker: avatarMarker(map, { avatar: p.avatar, label: p.name, ring: COLORS[p.start_team], size: 34 }),
  }));
  const byId = Object.fromEntries(data.players.map((p) => [p.id, p]));
  const events = data.players.filter((p) => p.caught_at).map((p) => ({ t: (ms(p.caught_at) - start) / 1000, text: `💥 ${(byId[p.caught_by] || {}).name || 'A hunter'} caught ${p.name}` })).sort((a, b) => a.t - b.t);
  const hunt = data.hunt_starts_at ? (ms(data.hunt_starts_at) - start) / 1000 : 0;

  if (!map.getSource('replay')) {
    map.addSource('replay', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({ id: 'replay-line', type: 'line', source: 'replay', layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': ['get', 'c'], 'line-width': 4, 'line-opacity': 0.75 } });
  }
  const pts = people.flatMap((p) => p.path.map((q) => [q[2], q[1]]));
  if (pts.length) {
    const lngs = pts.map((q) => q[0]), lats = pts.map((q) => q[1]);
    map.fitBounds([[Math.min(...lngs), Math.min(...lats)], [Math.max(...lngs), Math.max(...lats)]], { padding: { top: 90, bottom: 220, left: 50, right: 50 }, maxZoom: 17.5, pitch: 0, bearing: 0, duration: 800 });
  }

  const panel = document.createElement('div');
  panel.className = 'replay card';
  panel.setAttribute('role', 'region');
  panel.setAttribute('aria-label', 'Match replay');
  panel.innerHTML = `
    <div class="replay-top"><b>▶ Replay</b><span class="replay-clock" id="rpClock">0:00</span></div>
    <input type="range" id="rpSeek" min="0" max="1000" value="0" aria-label="Replay time">
    <p class="replay-event" id="rpEvent" aria-live="polite">${people.length ? 'Ghosts run and hide…' : 'No paths were recorded in this game.'}</p>
    <div class="replay-btns"><button class="btn soft slim" id="rpPlay">Pause</button><button class="btn primary slim" id="rpClose">Close replay</button></div>`;
  document.body.append(panel);
  const clock = panel.querySelector('#rpClock'), seek = panel.querySelector('#rpSeek'), ev = panel.querySelector('#rpEvent'), playBtn = panel.querySelector('#rpPlay');

  let t = 0, playing = people.length > 0, last = performance.now(), raf = 0, shown = -1;
  const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  function draw() {
    const feats = [];
    for (const p of people) {
      const at = posAt(p.path, t);
      if (!at) { p.marker.remove(); continue; }
      const team = t >= p.caughtT ? 'hunter' : p.start_team;
      p.marker.getElement().style.setProperty('--ring', COLORS[team]);
      p.marker.setLngLat(at.ll).addTo(map);
      // the part walked as a ghost stays blue; after a catch the path turns pink
      const walked = p.path.slice(0, at.i + 1);
      const asGhost = walked.filter((q) => q[0] <= p.caughtT).map((q) => [q[2], q[1]]);
      const after = walked.filter((q) => q[0] > p.caughtT).map((q) => [q[2], q[1]]);
      const pieces = team === p.start_team ? [[p.start_team, asGhost.concat([at.ll])]]
        : [[p.start_team, asGhost], ['hunter', asGhost.slice(-1).concat(after, [at.ll])]];
      for (const [tm, line] of pieces) if (line.length > 1) feats.push({ type: 'Feature', properties: { c: COLORS[tm] }, geometry: { type: 'LineString', coordinates: line } });
    }
    const src = map.getSource('replay');
    if (src) src.setData({ type: 'FeatureCollection', features: feats });
    clock.textContent = fmt(t);
    seek.value = String(Math.round((t / total) * 1000));
    let idx = -1; events.forEach((e, i) => { if (e.t <= t) idx = i; });
    if (idx !== shown) { shown = idx; ev.textContent = idx >= 0 ? events[idx].text : (t >= hunt ? 'The hunt is on!' : 'Ghosts run and hide…'); }
  }
  function frame(now) {
    if (playing) {
      t = Math.min(total, t + ((now - last) / PLAY_MS) * total);
      if (t >= total) { playing = false; playBtn.textContent = 'Play again'; ev.textContent = (data.winner === 'hunters' ? '🏁 Hunters win!' : '🏁 Ghosts win!') + (events.length ? ` Last catch: ${events[events.length - 1].text.slice(3)}` : ''); shown = -2; }
    }
    last = now;
    if (shown !== -2 || playing) draw();
    raf = requestAnimationFrame(frame);
  }
  playBtn.onclick = () => {
    if (!people.length) return;
    if (t >= total) { t = 0; shown = -1; }
    playing = !playing; playBtn.textContent = playing ? 'Pause' : 'Play';
  };
  seek.oninput = () => { t = (Number(seek.value) / 1000) * total; shown = -1; draw(); };
  panel.querySelector('#rpClose').onclick = close;
  raf = requestAnimationFrame(frame);
  function close() {
    cancelAnimationFrame(raf);
    people.forEach((p) => p.marker.remove());
    const src = map.getSource('replay');
    if (src) src.setData({ type: 'FeatureCollection', features: [] });
    panel.remove();
    onClose && onClose();
  }
  return { close };
}

// ---------------------------------------------------------------- story card
const loadImg = (src) => new Promise((res) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => res(null); i.src = src; });
function rrect(c, x, y, w, h, r) { c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath(); }
function wrap(c, text, maxW) {
  const words = text.split(' '), lines = []; let cur = '';
  for (const w of words) { const next = cur ? cur + ' ' + w : w; if (c.measureText(next).width > maxW && cur) { lines.push(cur); cur = w; } else cur = next; }
  if (cur) lines.push(cur);
  return lines;
}

export async function storyCard(data, meId) {
  const st = replayStats(data);
  const me = st.players.find((p) => p.id === meId);
  const headline = headlineFor(st, me);
  const highlights = [];
  st.players.filter((p) => st.lastIds.has(p.id) && p.id !== meId).slice(0, 2).forEach((p) => highlights.push({ p, title: 'Last Ghost', line: `${p.name} · ${p.never ? 'never caught' : `survived ${p.survived} min`}`, c: COLORS.ghost }));
  if (st.top && st.top.id !== meId) highlights.push({ p: st.top, title: 'Bloodhound', line: `${st.top.name} · ${plural(st.top.catches, 'catch')}`, c: COLORS.hunter });

  try { await Promise.all(['900 italic 80px Kanit', '700 40px Fredoka', '500 40px Fredoka'].map((f) => document.fonts.load(f))); } catch { /* fallbacks are fine */ }
  const [logo, myAv, ...avs] = await Promise.all([loadImg('/icons/icon-512.png'), me ? loadImg(`/a/${me.avatar}.png`) : null, ...highlights.map((h) => loadImg(`/a/${h.p.avatar}.png`))]);

  const W = 1080, H = 1920, cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const c = cv.getContext('2d');
  const bg = c.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, '#FBF3FC'); bg.addColorStop(0.55, '#EEF2FF'); bg.addColorStop(1, '#FDF0F7');
  c.fillStyle = bg; c.fillRect(0, 0, W, H);
  c.textAlign = 'center'; c.textBaseline = 'alphabetic';

  if (logo) c.drawImage(logo, W / 2 - 110, 120, 220, 220);
  c.fillStyle = '#3B2A6B'; c.font = '900 italic 92px Kanit, "Arial Black", sans-serif';
  c.fillText('GHOSTRUN', W / 2, 440);
  const hunters = data.winner === 'hunters';
  c.save(); c.translate(W / 2, 600); c.rotate(-0.05);
  c.fillStyle = hunters ? '#BE185D' : '#4338CA'; c.font = '900 italic 120px Kanit, "Arial Black", sans-serif';
  c.fillText(hunters ? 'HUNTERS WIN!' : 'GHOSTS WIN!', 0, 0); c.restore();
  c.fillStyle = '#6E5F8F'; c.font = '500 42px Fredoka, sans-serif';
  c.fillText(`${data.players.length} players · ${st.minutes} min · ${plural(st.catches, 'catch')}`, W / 2, 690);

  // my line
  let y = 760;
  c.fillStyle = '#FFFFFF'; rrect(c, 80, y, W - 160, 470, 48); c.fill();
  c.strokeStyle = me && me.wasGhost ? COLORS.ghost : COLORS.hunter; c.lineWidth = 8; c.stroke();
  if (myAv) { c.save(); c.beginPath(); c.arc(W / 2, y + 140, 100, 0, Math.PI * 2); c.clip(); c.drawImage(myAv, W / 2 - 100, y + 40, 200, 200); c.restore(); }
  c.fillStyle = '#3B2A6B'; c.font = '700 58px Fredoka, sans-serif';
  wrap(c, headline || 'I played Ghostrun', W - 240).slice(0, 3).forEach((l, i) => c.fillText(l, W / 2, y + 320 + i * 68));

  // highlights
  y = 1290;
  for (const [i, h] of highlights.slice(0, 2).entries()) {
    c.fillStyle = '#FFFFFF'; rrect(c, 80, y, W - 160, 170, 40); c.fill();
    c.strokeStyle = h.c; c.lineWidth = 6; c.stroke();
    if (avs[i]) { c.save(); c.beginPath(); c.arc(185, y + 85, 60, 0, Math.PI * 2); c.clip(); c.drawImage(avs[i], 125, y + 25, 120, 120); c.restore(); }
    c.textAlign = 'left';
    c.fillStyle = h.c; c.font = '900 italic 44px Kanit, "Arial Black", sans-serif'; c.fillText(h.title, 280, y + 72);
    c.fillStyle = '#3B2A6B'; c.font = '600 40px Fredoka, sans-serif';
    c.fillText(wrap(c, h.line, W - 400)[0], 280, y + 128);
    c.textAlign = 'center';
    y += 200;
  }

  c.fillStyle = '#7C5CD6'; c.font = '700 48px Fredoka, sans-serif';
  c.fillText('Play free: playghostrun.vercel.app', W / 2, H - 130);
  const blob = await new Promise((res) => cv.toBlob(res, 'image/png'));
  return { blob, headline };
}

export async function shareStoryCard(data, meId) {
  const { blob, headline } = await storyCard(data, meId);
  const file = new File([blob], 'ghostrun-story.png', { type: 'image/png' });
  const text = `${headline}. Play Ghostrun: https://playghostrun.vercel.app`;
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], text }); return 'shared'; } catch (e) { if (e && e.name === 'AbortError') return 'cancelled'; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = 'ghostrun-story.png';
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  return 'downloaded';
}
