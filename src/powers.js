// Powers: each player can use each one once per game. The server checks every rule
// (team, once-only, head start, decoy distance); this file only shows the choices.
export const POWERS = {
  decoy: { name: 'Decoy', team: 'ghost', icon: '🎭', what: 'The next ping shows a fake spot you pick, 150 to 300 m from you.' },
  vanish: { name: 'Vanish', team: 'ghost', icon: '🫥', what: 'You are left out of the next ping, and you skip its photo hint.' },
  radar: { name: 'Radar scan', team: 'hunter', icon: '📡', what: 'Right now: a rough circle around every ghost. Never their exact spot.' },
  sniff: { name: 'Sniff', team: 'hunter', icon: '👃', what: 'For 30 seconds, see if one ghost is hot or cold. They get warned.' },
};

export const SNIFF_LEVELS = {
  burning: '🔥🔥 Burning hot',
  hot: '🔥 Hot',
  warm: '🌤️ Warm',
  cold: '❄️ Cold',
  unknown: '… no signal',
};

// Why a power can't be used right now, or '' if it can.
export function powerBlocked(key, S, now) {
  const p = POWERS[key], g = S.game;
  if (!g.powers_on) return 'Powers are off in this game';
  if ((S.my_powers || []).includes(key)) return 'Used';
  if (p.team !== S.me.team) return p.team === 'ghost' ? 'Ghosts only' : 'Hunters only';
  if (p.team === 'ghost' && !g.next_ping_at) return 'No pings in this mode';
  if (p.team === 'hunter' && now < new Date(g.hunt_starts_at).getTime()) return 'After the head start';
  return '';
}

// How many powers this player can still use.
export function powersLeft(S, now) {
  return Object.keys(POWERS).filter((k) => POWERS[k].team === S.me.team && !powerBlocked(k, S, now)).length;
}
