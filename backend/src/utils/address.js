// Street address for a coordinate. Google when GOOGLE_MAPS_SERVER_KEY is set, otherwise OpenStreetMap.
// Only the coordinate is sent. OpenStreetMap allows ~1 request/second, so its lookups run one at a time.
const CACHE_MAX = 5000;
const cache = new Map();
let chain = Promise.resolve();

const json = async (url, headers = {}) => {
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
  return r.ok ? r.json() : null;
};

const google = async (lat, lng) =>
  (
    await json(
      `https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&language=en&key=${process.env.GOOGLE_MAPS_SERVER_KEY}`,
    )
  )?.results?.[0]?.formatted_address;

const osm = (lat, lng) => {
  const p = chain.then(() =>
    json(
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&lat=${lat}&lon=${lng}`,
      { "User-Agent": "NestTransport-tracking/1.0", "Accept-Language": "en" },
    ),
  );
  chain = p
    .catch(() => {})
    .then(() => new Promise((r) => setTimeout(r, 1100)));
  return p.then((j) => j?.display_name);
};

/** Never throws: an address is a nicety, the coordinate is the data. */
export async function addressOf(lat, lng) {
  const k = `${lat.toFixed(4)},${lng.toFixed(4)}`;
  if (cache.has(k)) return cache.get(k);
  let a = null;
  try {
    if (process.env.GOOGLE_MAPS_SERVER_KEY) a = await google(lat, lng);
  } catch {
    /* fall back to OpenStreetMap */
  }
  try {
    a ||= await osm(lat, lng);
  } catch {
    /* offline or blocked */
  }
  if (!a) return null;
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(k, a);
  return a;
}
