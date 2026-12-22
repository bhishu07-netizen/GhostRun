// First-play guide: "tap here, now tap there" coach marks for first-time players.
// Each screen's guide shows once per phone (kept under gr.* so "Delete my data" wipes it too)
// and can be replayed from the home screen or the game menu. It never blocks the game:
// the dim layer lets taps through, so the player can tap the highlighted button itself.

const KEY = (name) => `gr.guide.${name}`;
const seen = (name) => { try { return localStorage.getItem(KEY(name)) === '1'; } catch { return true; } };
const markSeen = (name) => { try { localStorage.setItem(KEY(name), '1'); } catch { /* private mode */ } };

let active = null; // { name, steps, i, raf, off }

export function guideActive() { return !!active; }

export function resetGuides() {
  try { Object.keys(localStorage).filter((k) => k.startsWith('gr.guide.')).forEach((k) => localStorage.removeItem(k)); } catch { /* ignore */ }
}

// steps: [{ el: css selector, icon, text, tap: true when tapping the target should move on }]
export function guide(name, steps, { force = false } = {}) {
  if (active && active.name === name && !force) return;
  if (!force && seen(name)) return;
  const live = steps.filter((s) => document.querySelector(s.el));
  if (!live.length) return;
  if (active) stop();
  markSeen(name);

  const spot = document.createElement('div');
  spot.className = 'coach-spot';
  const bubble = document.createElement('div');
  bubble.className = 'coach-bubble';
  bubble.setAttribute('role', 'dialog');
  bubble.setAttribute('aria-live', 'polite');
  bubble.setAttribute('aria-label', 'How to play');
  document.body.append(spot, bubble);

  active = { name, steps: live, i: 0, spot, bubble };

  const onTap = (e) => {
    const s = active && active.steps[active.i];
    if (!s || !s.tap) return;
    const target = document.querySelector(s.el);
    if (target && target.contains(e.target)) setTimeout(next, 0);
  };
  document.addEventListener('click', onTap, true);
  active.off = () => document.removeEventListener('click', onTap, true);

  show();
  const loop = () => { if (!active) return; place(); active.raf = requestAnimationFrame(loop); };
  active.raf = requestAnimationFrame(loop);
}

function show() {
  const { steps, i, bubble } = active;
  const s = steps[i];
  const last = i === steps.length - 1;
  bubble.innerHTML = `
    <div class="coach-icon" aria-hidden="true">${s.icon || '👉'}</div>
    <p class="coach-text">${s.text}</p>
    <div class="coach-foot">
      <span class="coach-dots" aria-label="Step ${i + 1} of ${steps.length}">${steps.map((_, k) => `<i class="${k === i ? 'on' : ''}"></i>`).join('')}</span>
      ${last ? '' : '<button class="coach-skip" type="button">Skip</button>'}
      <button class="coach-next" type="button">${last ? 'Got it 👍' : 'Next ›'}</button>
    </div>`;
  bubble.querySelector('.coach-next').onclick = next;
  const skip = bubble.querySelector('.coach-skip');
  if (skip) skip.onclick = stop;
  const target = document.querySelector(s.el);
  if (target && target.scrollIntoView) target.scrollIntoView({ block: 'center', behavior: 'smooth' });
  bubble.classList.remove('pop'); void bubble.offsetWidth; bubble.classList.add('pop');
  place();
}

function place() {
  const { steps, i, spot, bubble } = active;
  const target = document.querySelector(steps[i].el);
  if (!target) { // the screen changed under the guide: wait a moment, then close it
    active.missing = (active.missing || 0) + 1;
    if (active.missing > 45) { stop(); return; }
    spot.hidden = true; return;
  }
  active.missing = 0;
  const r = target.getBoundingClientRect();
  if (!r.width && !r.height) { spot.hidden = true; return; }
  spot.hidden = false;
  const pad = 6;
  Object.assign(spot.style, { left: `${r.left - pad}px`, top: `${r.top - pad}px`, width: `${r.width + pad * 2}px`, height: `${r.height + pad * 2}px` });
  const vh = window.innerHeight;
  const below = vh - r.bottom, above = r.top;
  const bh = bubble.offsetHeight || 160;
  if (below >= bh + 24 || below >= above) { bubble.style.top = `${Math.min(r.bottom + 14, vh - bh - 12)}px`; bubble.style.bottom = ''; }
  else { bubble.style.top = `${Math.max(12, r.top - bh - 14)}px`; bubble.style.bottom = ''; }
}

function next() {
  if (!active) return;
  if (active.i >= active.steps.length - 1) return stop();
  active.i += 1;
  show();
}

export function stopGuide() { if (active) stop(); }

function stop() {
  cancelAnimationFrame(active.raf);
  active.off();
  active.spot.remove();
  active.bubble.remove();
  active = null;
}
