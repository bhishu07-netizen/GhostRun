// The map library is most of Ghostrun's code, so the first screen shows without it and the
// map loads right after. Until then `map` queues the calls made to it and replays them, in
// order, once the real map exists. Game screens wait for `loadMap()` before they draw.

let real = null, mod = null, loading = null;
const queue = [];
const EMPTY = { getSource: () => undefined, getLayer: () => undefined, getBearing: () => 0, getZoom: () => 0, loaded: () => false };

export const map = new Proxy({}, {
  get(_, key) {
    if (real) { const v = real[key]; return typeof v === 'function' ? v.bind(real) : v; }
    if (key in EMPTY) return EMPTY[key];
    if (key === 'then') return undefined; // not a promise
    return (...args) => { queue.push([key, args]); };
  },
  set(_, key, value) { if (real) real[key] = value; else queue.push([null, [key, value]]); return true; },
});

export function loadMap(onError, start) {
  if (!loading) {
    loading = Promise.all([import('./map.js'), import('./mapControls.js')]).then(([m, controls]) => {
      mod = m;
      real = m.createMap(onError, start);
      for (const [key, args] of queue.splice(0)) {
        if (key === null) real[args[0]] = args[1];
        else real[key](...args);
      }
      return { map: real, controls };
    });
  }
  return loading;
}

export const realMap = () => real;
// only for game screens, which run after loadMap() has finished
export const avatarMarker = (opts) => mod.avatarMarker(real, opts);
