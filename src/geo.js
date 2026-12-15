// Map helpers with no map library in them, so the first screen can use them before the
// (big) map code has loaded.
export const WORLD_VIEW = { center: [20, 20], zoom: 1.4, pitch: 0, bearing: 0 };
// close enough to read street names and see buildings, like a maps app
export const localView = (lngLat) => ({ center: lngLat, zoom: 17, pitch: 40, bearing: -15 });
// where Ghostrun began (Chandigarh University): what the map shows until we know where the player is
export const DEFAULT_VIEW = localView([76.5759, 30.7701]);

export function circle([lng, lat], radiusM, steps = 48) {
  const coords = [];
  const dLat = radiusM / 111320;
  const dLng = radiusM / (111320 * Math.cos((lat * Math.PI) / 180));
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    coords.push([lng + dLng * Math.cos(a), lat + dLat * Math.sin(a)]);
  }
  return { type: 'Feature', geometry: { type: 'Polygon', coordinates: [coords] }, properties: {} };
}
