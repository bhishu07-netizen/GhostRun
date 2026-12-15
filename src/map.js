import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { pastelStyle, buildingHeight, SAT_HIDDEN, LABEL_INK } from './pastelStyle.js';
import { DEFAULT_VIEW } from './geo.js';

export { WORLD_VIEW, localView, DEFAULT_VIEW, circle } from './geo.js';

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// start where this player last played, or on the default spot (never a far-off globe)
export function createMap(onError, start = DEFAULT_VIEW) {
  const map = new maplibregl.Map({
    container: 'map',
    style: pastelStyle(),
    ...start,
    minZoom: 1,
    maxZoom: 19.5,
    attributionControl: false,
  });
  map.on('style.load', () => { try { map.setProjection({ type: 'globe' }); } catch { /* flat map is fine */ } });
  map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-left');
  map.on('error', (e) => onError && onError((e && e.error && e.error.message) || 'Map error'));

  let grown = false;
  const grow = () => {
    if (grown) return;
    grown = true;
    if (reduceMotion) { map.setPaintProperty('building-3d', 'fill-extrusion-height', buildingHeight(1)); return; }
    const t0 = performance.now();
    const step = (now) => {
      const p = Math.min(1, (now - t0) / 1400);
      const k = 1 - Math.pow(1 - p, 3) + Math.sin(p * Math.PI) * 0.08;
      map.setPaintProperty('building-3d', 'fill-extrusion-height', buildingHeight(p < 1 ? k : 1));
      if (p < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
    // if the tab is in the background, rAF never fires: make sure buildings still stand up
    setTimeout(() => map.setPaintProperty('building-3d', 'fill-extrusion-height', buildingHeight(1)), 2500);
  };
  // buildings grow the first time we're close enough to see them
  const maybeGrow = () => { if (map.getZoom() >= 14) grow(); };
  map.on('load', maybeGrow);
  map.on('zoomend', maybeGrow);

  // gentle orbit for menu screens
  let orbiting = false;
  // Never start an ease from inside a 'moveend': flyTo() fires moveend from its own stop(), and an
  // ease started there is overwritten without its frame being cancelled, which crashes MapLibre's
  // render loop ("_onEaseFrame is not a function"). So wait a tick and only go if nothing is moving.
  const later = (f) => setTimeout(() => { if (!map.isMoving()) f(); }, 0);
  const spin = () => later(() => {
    if (!orbiting) return;
    if (map.getZoom() < 5) { const c = map.getCenter(); map.easeTo({ center: [c.lng + 12, c.lat], duration: 4000, easing: (x) => x }); } // turn the globe
    else if (!map.lockNorth) map.easeTo({ bearing: map.getBearing() + 8, duration: 4000, easing: (x) => x }); // circle the neighbourhood
  });
  map.on('moveend', spin);
  // "North up" keeps the top of the screen pointing north, whatever moved the camera
  map.lockNorth = false;
  map.on('moveend', () => later(() => { if (map.lockNorth && Math.abs(map.getBearing()) > 0.5) map.easeTo({ bearing: 0, duration: 250 }); }));

  // 'pastel' (our drawn map) or 'satellite' (photos with the names on top)
  map.mapType = 'pastel';
  const paintType = (type) => {
    const sat = type === 'satellite';
    map.setLayoutProperty('satellite', 'visibility', sat ? 'visible' : 'none');
    SAT_HIDDEN.forEach((id) => map.setLayoutProperty(id, 'visibility', sat ? 'none' : 'visible'));
    Object.entries(LABEL_INK).forEach(([id, ink]) => {
      map.setPaintProperty(id, 'text-color', sat ? '#FFFFFF' : ink);
      map.setPaintProperty(id, 'text-halo-color', sat ? 'rgba(25, 15, 55, 0.9)' : '#FFFFFF');
    });
  };
  map.setMapType = (type) => {
    map.mapType = type;
    if (map.style && map.getLayer('satellite')) paintType(type); else map.once('style.load', () => paintType(map.mapType));
  };
  ['mousedown', 'touchstart', 'wheel', 'dragstart'].forEach((ev) => map.on(ev, () => { orbiting = false; }));
  map.setOrbit = (on) => {
    if (reduceMotion) return;
    orbiting = on;
    if (on) { if (map.loaded()) spin(); else map.once('load', spin); }
  };
  return map;
}

// avatar marker that we can move and fade
export function avatarMarker(map, { avatar, label, ring, size = 40, echo = false }) {
  const el = document.createElement('div');
  el.className = 'mk' + (echo ? ' echo' : '');
  el.style.setProperty('--ring', ring);
  const img = document.createElement('img');
  img.src = `/a/${avatar}.png`;
  img.alt = '';
  img.width = size; img.height = size;
  const tag = document.createElement('span');
  tag.textContent = label;
  el.append(img, tag);
  const m = new maplibregl.Marker({ element: el, anchor: 'center' });
  m.setLabel = (t) => { tag.textContent = t; };
  m.setOpacity = (o) => { el.style.opacity = o; };
  return m;
}
