import * as https from 'https';
import * as vscode from 'vscode';

// The real weather (capibaraPet.weather: "real"): the current weather and today's sunrise
// and sunset at capibaraPet.location, from Open-Meteo (https://open-meteo.com: free, no
// key, CC BY 4.0). Only that place is ever sent, only while the real weather is on, at
// most every half hour (the result is shared by every VS Code window). Without it, or
// offline, the scenery keeps its made-up weather.

export type Sky = 'clear' | 'cloudy' | 'rain' | 'storm' | 'fog' | 'snow';

// What the scenery gets. Sunrise and sunset are epoch ms (absent near the poles).
export interface LiveWeather { weather: Sky; sunrise?: number; sunset?: number; place: string; }

interface Place { lat: number; lon: number; label: string; }
interface Cached extends LiveWeather { location: string; lat: number; lon: number; at: number; }

export type GetJson = (url: string) => Promise<any>;

export const REFRESH_MS = 30 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;          // after a network error
const STALE_MS = 6 * 60 * 60 * 1000;     // offline: older than this isn't "the weather now"
const CACHE_KEY = 'capibaraPet.realWeather';

// WMO weather interpretation codes (as Open-Meteo reports them) -> the scenery's six skies.
export function skyFromCode(code: number): Sky {
  if (code <= 1) { return 'clear'; }                 // clear, mainly clear
  if (code === 45 || code === 48) { return 'fog'; }  // fog, rime fog
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) { return 'snow'; }
  if (code >= 95) { return 'storm'; }                // thunderstorms (with hail)
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) { return 'rain'; } // drizzle, rain, showers
  return 'cloudy';                                   // partly cloudy, overcast, anything else
}

// "-16.5, -68.15" -> coordinates (no lookup needed); anything else is a place name.
export function parseCoords(s: string): { lat: number; lon: number } | null {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*[,;]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(s);
  if (!m) { return null; }
  const lat = Number(m[1]), lon = Number(m[2]);
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
}

const norm = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

// "La Paz" -> the most populous La Paz; "La Paz, Bolivia" (or ", BO", or a region) narrows
// it down. Null when nothing matches.
export async function geocode(location: string, lang: string, get: GetJson): Promise<Place | null> {
  const coords = parseCoords(location);
  if (coords) { return { ...coords, label: location.trim() }; }
  const [name, ...rest] = location.split(',').map((p) => p.trim()).filter(Boolean);
  if (!name) { return null; }
  const url = 'https://geocoding-api.open-meteo.com/v1/search?count=20&format=json' +
    `&name=${encodeURIComponent(name)}&language=${encodeURIComponent(lang.split('-')[0] || 'en')}`;
  const res = await get(url);
  type Hit = { name: string; latitude: number; longitude: number; country?: string; country_code?: string; admin1?: string; population?: number };
  let hits: Hit[] = Array.isArray(res?.results) ? res.results : [];
  for (const q of rest.map(norm)) {
    hits = hits.filter((h) => [h.country, h.country_code, h.admin1].some((v) => v && norm(v) === q));
  }
  if (!hits.length) { return null; }
  const best = hits.reduce((a, b) => ((b.population || 0) > (a.population || 0) ? b : a));
  return { lat: best.latitude, lon: best.longitude, label: [best.name, best.country].filter(Boolean).join(', ') };
}

export async function fetchWeather(lat: number, lon: number, get: GetJson): Promise<Omit<LiveWeather, 'place'>> {
  const res = await get('https://api.open-meteo.com/v1/forecast?current=weather_code' +
    `&daily=sunrise,sunset&timezone=auto&forecast_days=1&timeformat=unixtime&latitude=${lat}&longitude=${lon}`);
  const code = res?.current?.weather_code;
  if (typeof code !== 'number') { throw new Error('no weather in the response'); }
  const sec = (a: unknown) => (Array.isArray(a) && typeof a[0] === 'number' ? a[0] * 1000 : undefined);
  return { weather: skyFromCode(code), sunrise: sec(res.daily?.sunrise), sunset: sec(res.daily?.sunset) };
}

// GET a JSON document. The extension host's https honours VS Code's proxy settings.
export const httpsGetJson: GetJson = (url) => new Promise((resolve, reject) => {
  const req = https.get(url, { headers: { 'User-Agent': 'capibara-pet-vscode', Accept: 'application/json' }, timeout: 10000 }, (res) => {
    if (res.statusCode !== 200) { res.resume(); reject(new Error(`HTTP ${res.statusCode}`)); return; }
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', reject);
});

export interface WatchOptions {
  state: vscode.Memento;                       // globalState: the cache, shared by windows
  onChange: (w: LiveWeather | null) => void;   // null: back to the made-up weather
  lang?: string;
  get?: GetJson;
  now?: () => number;
}

// Keeps the real weather up to date while capibaraPet.weather is "real".
export function watchRealWeather(opts: WatchOptions, subs: vscode.Disposable[]) {
  const get = opts.get || httpsGetJson, now = opts.now || Date.now;
  let timer: ReturnType<typeof setTimeout> | undefined, run = 0, warned = '';
  const settings = () => {
    const c = vscode.workspace.getConfiguration('capibaraPet');
    const on = c.get<boolean>('enabled', true) && c.get<string>('weather', 'auto') === 'real';
    return { on, location: (c.get<string>('location', '') || '').trim() };
  };
  const later = (ms: number) => { clearTimeout(timer); timer = setTimeout(update, ms); };
  const warn = (key: string, text: string) => {
    if (warned === key) { return; } // once per problem, not every half hour
    warned = key;
    const open = vscode.l10n.t('Open Settings');
    void vscode.window.showWarningMessage(text, open).then((pick) => {
      if (pick === open) { void vscode.commands.executeCommand('workbench.action.openSettings', 'capibaraPet.location'); }
    });
  };

  async function update() {
    const me = ++run; // a newer update (settings changed) supersedes this one
    clearTimeout(timer);
    const { on, location } = settings();
    if (!on) { opts.onChange(null); return; }
    if (!location) {
      opts.onChange(null);
      warn('nolocation', vscode.l10n.t('Set your city in the Capibara Pet settings to get the real weather.'));
      return;
    }
    const cached = opts.state.get<Cached>(CACHE_KEY);
    const same = cached && cached.location === location;
    if (same && now() - cached.at < REFRESH_MS) { // fresh enough (maybe fetched by another window)
      opts.onChange(live(cached));
      later(cached.at + REFRESH_MS - now());
      return;
    }
    try {
      const place = same ? { lat: cached.lat, lon: cached.lon, label: cached.place } : await geocode(location, opts.lang || 'en', get);
      if (me !== run) { return; }
      if (!place) {
        opts.onChange(null);
        warn('notfound:' + location, vscode.l10n.t('Capibara Pet couldn\'t find "{0}". Try a nearby city, add the country ("La Paz, Bolivia") or use coordinates ("-16.5, -68.15").', location));
        return;
      }
      const w = await fetchWeather(place.lat, place.lon, get);
      if (me !== run) { return; }
      const entry: Cached = { ...w, place: place.label, location, lat: place.lat, lon: place.lon, at: now() };
      await opts.state.update(CACHE_KEY, entry);
      warned = '';
      opts.onChange(live(entry));
      later(REFRESH_MS);
    } catch {
      if (me !== run) { return; }
      // Offline: the last known weather if it's recent, else the made-up one.
      opts.onChange(same && now() - cached.at < STALE_MS ? live(cached) : null);
      later(RETRY_MS);
    }
  }

  subs.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (['weather', 'location', 'enabled'].some((k) => e.affectsConfiguration('capibaraPet.' + k))) {
        warned = '';
        void update();
      }
    }),
    { dispose: () => { run++; clearTimeout(timer); } },
  );
  void update();
}

const live = (c: Cached): LiveWeather => ({ weather: c.weather, sunrise: c.sunrise, sunset: c.sunset, place: c.place });
