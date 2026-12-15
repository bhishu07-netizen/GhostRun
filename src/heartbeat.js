// Heartbeat: the ghost's phone beats when a hunter is close. The server only sends a level
// (0 = nobody close, 1 = a hunter within 50 m, 2 = within 20 m), never a distance.
// Phones that can vibrate get a lub-dub buzz; the others (iPhone) get a beating heart on
// screen and a soft thump sound. The heart shows everywhere so the beat is never missed.

const canVibrate = typeof navigator.vibrate === 'function';
let level = 0, timer = null, audio = null, heart = null;

// browsers only allow sound after a tap, so get the audio ready on the first one
function unlockAudio() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (Ctx && !audio) audio = new Ctx();
    if (audio && audio.state === 'suspended') audio.resume();
  } catch { /* no sound, the heart still beats */ }
}
document.addEventListener('pointerdown', unlockAudio, { passive: true });

function thump(when, gain) {
  if (!audio || audio.state !== 'running') return;
  const o = audio.createOscillator(), g = audio.createGain();
  o.type = 'sine';
  o.frequency.setValueAtTime(70, when);
  o.frequency.exponentialRampToValueAtTime(42, when + 0.12);
  g.gain.setValueAtTime(0.0001, when);
  g.gain.exponentialRampToValueAtTime(gain, when + 0.015);
  g.gain.exponentialRampToValueAtTime(0.0001, when + 0.16);
  o.connect(g).connect(audio.destination);
  o.start(when); o.stop(when + 0.18);
}

function beat() {
  if (document.visibilityState !== 'visible') return;
  if (canVibrate) {
    try { navigator.vibrate(level === 2 ? [70, 90, 110] : [50, 110, 70]); } catch { /* ignore */ }
  } else if (audio && audio.state === 'running') {
    const t = audio.currentTime + 0.01, loud = level === 2 ? 0.35 : 0.2;
    thump(t, loud); thump(t + 0.2, loud * 0.75);
  }
}

function ensureHeart() {
  if (heart) return heart;
  heart = document.createElement('div');
  heart.className = 'heartbeat';
  heart.setAttribute('role', 'status');
  heart.setAttribute('aria-live', 'polite');
  heart.innerHTML = '<span class="heart" aria-hidden="true">❤️</span><span class="label"></span>';
  document.body.append(heart);
  return heart;
}

export function setHeartbeat(next) {
  next = next === 2 ? 2 : next === 1 ? 1 : 0;
  if (next === level) return;
  level = next;
  clearInterval(timer); timer = null;
  const h = ensureHeart();
  h.hidden = level === 0;
  h.classList.toggle('fast', level === 2);
  h.querySelector('.label').textContent = level === 2 ? 'A hunter is very close!' : level === 1 ? 'A hunter is nearby' : '';
  if (level) { beat(); timer = setInterval(beat, level === 2 ? 650 : 1300); }
}
