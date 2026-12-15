// Sticker chat: six stickers, no text. The server picks who sees each one (your team while the
// game runs, everyone in the lobby and after it) and rate limits sending.
export const STICKERS = [
  ['isee', 'I see you'], ['run', 'Run!'], ['hiding', 'Hiding'],
  ['out', "I'm out"], ['timesup', "Time's up"], ['gg', 'Good game'],
];
const LABEL = Object.fromEntries(STICKERS);

let layer = null, sheet = null, primed = false;
const shown = new Set();

function ensureLayer() {
  if (layer) return layer;
  layer = document.createElement('div');
  layer.className = 'sticker-feed';
  layer.setAttribute('aria-live', 'polite');
  document.body.appendChild(layer);
  return layer;
}

// new stickers from get_state float up for a few seconds. On the first poll the ones already
// there are only marked seen, so joining a game doesn't replay two minutes of stickers.
export function showStickers(list, players, meId) {
  if (!list) return;
  if (!primed) { list.forEach((s) => shown.add(s.id)); primed = true; return; }
  list.forEach((s) => {
    if (shown.has(s.id)) return;
    shown.add(s.id);
    if (!LABEL[s.sticker]) return;
    const p = players.find((x) => x.id === s.player_id);
    const who = s.player_id === meId ? 'You' : (p ? p.name : 'Someone');
    const el = document.createElement('div');
    el.className = 'sticker-bubble';
    el.dataset.sticker = s.sticker;
    const av = document.createElement('img'); av.className = 'av'; av.alt = ''; av.src = `/a/${p ? p.avatar : 'ghost'}.png`;
    const st = document.createElement('img'); st.className = 'st'; st.src = `/e/${s.sticker}.png`; st.alt = LABEL[s.sticker];
    const name = document.createElement('span'); name.textContent = who;
    el.append(av, name, st);
    ensureLayer().appendChild(el);
    while (layer.children.length > 3) layer.firstChild.remove();
    setTimeout(() => el.remove(), 4200);
  });
}

export function resetStickers() { primed = false; shown.clear(); if (layer) layer.innerHTML = ''; closeStickerSheet(); }

export function closeStickerSheet() { if (sheet) { sheet.remove(); sheet = null; } }

// the picker: one tap sends. `send(name)` returns a promise; its error message is shown.
export function openStickerSheet(send, hint) {
  closeStickerSheet();
  sheet = document.createElement('div');
  sheet.className = 'sticker-sheet card';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-label', 'Send a sticker');
  sheet.innerHTML = `<div class="row between"><b>Send a sticker</b><button class="chip" id="stClose" aria-label="Close">✕</button></div>
    <p class="muted small">${hint}</p>
    <div class="sticker-grid">${STICKERS.map(([k, l]) => `<button class="st-btn" data-st="${k}"><img src="/e/${k}.png" alt=""><span>${l}</span></button>`).join('')}</div>
    <p class="err" id="stErr" hidden></p>`;
  document.body.appendChild(sheet);
  sheet.querySelector('#stClose').onclick = closeStickerSheet;
  const err = sheet.querySelector('#stErr');
  sheet.querySelectorAll('.st-btn').forEach((b) => b.onclick = async () => {
    sheet.querySelectorAll('.st-btn').forEach((x) => { x.disabled = true; });
    try { await send(b.dataset.st); closeStickerSheet(); }
    catch (x) {
      err.textContent = x.message; err.hidden = false;
      if (sheet) sheet.querySelectorAll('.st-btn').forEach((x2) => { x2.disabled = false; });
    }
  });
}
