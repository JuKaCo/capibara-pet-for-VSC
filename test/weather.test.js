// Unit test for src/weather.ts (the real weather), run against a fake `vscode` and a fake
// Open-Meteo — no build, no network. It checks the WMO code mapping, the place lookup,
// the forecast parsing, and the watcher: settings, the shared cache, warnings and offline.
'use strict';
const path = require('path');
const fs = require('fs');
const Module = require('module');
const { ROOT } = require('./harness');
const ts = require(path.join(ROOT, 'node_modules', 'typescript'));

let fails = 0;
const check = (label, ok, detail) => {
  if (!ok) { fails++; }
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (ok || detail === undefined ? '' : `  ${JSON.stringify(detail)}`));
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const flush = async () => { for (let i = 0; i < 10; i++) { await new Promise((r) => setImmediate(r)); } };

// The fake `vscode`: settings, the config-change event, warnings (pick `answer`), commands.
const settings = {}, warnings = [], executed = [];
let configHandlers = [], answer;
const vscode = {
  workspace: {
    getConfiguration: () => ({ get: (k, d) => (k in settings ? settings[k] : d) }),
    onDidChangeConfiguration: (f) => { configHandlers.push(f); return { dispose() {} }; },
  },
  window: { showWarningMessage: (text, ...items) => { warnings.push(text); return Promise.resolve(answer); } },
  commands: { executeCommand: async (...a) => { executed.push(a); } },
  l10n: { t: (s, ...args) => s.replace(/\{(\d+)\}/g, (_, i) => args[i]) },
};
const changed = (key) => configHandlers.forEach((f) => f({ affectsConfiguration: (s) => s === 'capibaraPet.' + key }));

const weather = (() => {
  const origLoad = Module._load;
  Module._load = function (req, ...rest) { return req === 'vscode' ? vscode : origLoad.call(this, req, ...rest); };
  try {
    const src = fs.readFileSync(path.join(ROOT, 'src', 'weather.ts'), 'utf8');
    const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
    const m = new Module('weather');
    m.paths = Module._nodeModulePaths(ROOT);
    m._compile(js, path.join(ROOT, 'src', 'weather.js'));
    return m.exports;
  } finally {
    Module._load = origLoad;
  }
})();

// The fake Open-Meteo: two La Paz (Mexico's and Bolivia's, the bigger one) and a snowy forecast.
const LA_PAZ = { results: [
  { name: 'La Paz', latitude: 24.14, longitude: -110.31, country: 'México', country_code: 'MX', admin1: 'Baja California Sur', population: 250000 },
  { name: 'La Paz', latitude: -16.5, longitude: -68.15, country: 'Bolivia', country_code: 'BO', admin1: 'La Paz', population: 812799 },
] };
const FORECAST = { current: { weather_code: 73 }, daily: { sunrise: [1767000000], sunset: [1767045000] } };
let calls = [], offline = false;
const get = async (url) => {
  calls.push(url);
  if (offline) { throw new Error('offline'); }
  if (url.includes('geocoding-api')) { return /name=la%20paz/i.test(url) ? LA_PAZ : { generationtime_ms: 0.1 }; }
  return FORECAST;
};

(async () => {
  // --- WMO codes -> the six skies
  const codes = { 0: 'clear', 1: 'clear', 2: 'cloudy', 3: 'cloudy', 45: 'fog', 48: 'fog', 51: 'rain', 57: 'rain',
    61: 'rain', 67: 'rain', 71: 'snow', 77: 'snow', 80: 'rain', 82: 'rain', 85: 'snow', 86: 'snow', 95: 'storm', 99: 'storm' };
  const wrong = Object.keys(codes).filter((c) => weather.skyFromCode(Number(c)) !== codes[c]);
  check('WMO codes -> skies', !wrong.length, wrong.map((c) => [c, weather.skyFromCode(Number(c))]));

  // --- coordinates
  check('coords: "-16.5, -68.15"', same(weather.parseCoords('-16.5, -68.15'), { lat: -16.5, lon: -68.15 }));
  check('coords: "10;20"', same(weather.parseCoords(' 10;20 '), { lat: 10, lon: 20 }));
  check('coords: out of range / a name -> null', weather.parseCoords('100, 0') === null && weather.parseCoords('La Paz') === null);

  // --- place lookup
  calls = [];
  const lp = await weather.geocode('La Paz', 'es-419', get);
  check('"La Paz": the most populous one', lp && lp.lat === -16.5 && lp.label === 'La Paz, Bolivia', lp);
  check('lookup in the editor\'s language, name encoded', /language=es(&|$)/.test(calls[0]) && /name=La%20Paz/.test(calls[0]), calls);
  const mx = await weather.geocode('La Paz, Mexico', 'en', get);
  check('"La Paz, Mexico": the country narrows it (accents ignored)', mx && mx.lat === 24.14, mx);
  const bo = await weather.geocode('la paz, bo', 'en', get);
  check('"la paz, bo": a country code works too', bo && bo.lat === -16.5, bo);
  const bcs = await weather.geocode('La Paz, Baja California Sur', 'en', get);
  check('a region works too', bcs && bcs.lat === 24.14, bcs);
  check('not found -> null', (await weather.geocode('Atlantis', 'en', get)) === null &&
    (await weather.geocode('La Paz, Peru', 'en', get)) === null);
  calls = [];
  const xy = await weather.geocode('-16.5,-68.15', 'en', get);
  check('coordinates: no lookup', calls.length === 0 && xy.lat === -16.5 && xy.label === '-16.5,-68.15', [calls, xy]);

  // --- forecast
  calls = [];
  const fw = await weather.fetchWeather(-16.5, -68.15, get);
  check('forecast: sky, sunrise and sunset (ms)', same(fw, { weather: 'snow', sunrise: 1767000000000, sunset: 1767045000000 }), fw);
  check('forecast: asks for the place\'s own day', /latitude=-16\.5&longitude=-68\.15/.test(calls[0]) && /timezone=auto/.test(calls[0]), calls);
  let threw = false;
  try { await weather.fetchWeather(0, 0, async () => ({ error: true })); } catch { threw = true; }
  check('forecast without a weather code: an error', threw);

  // --- the watcher
  let now = 1767010000000;
  const store = {};
  const state = { get: (k) => store[k], update: async (k, v) => { store[k] = v; } };
  const watch = () => {
    const seen = [], subs = [];
    weather.watchRealWeather({ state, get, lang: 'en', now: () => now, onChange: (w) => seen.push(w) }, subs);
    return { seen, stop: () => { subs.forEach((s) => s.dispose()); configHandlers = []; } };
  };
  const reset = () => { calls = []; warnings.length = 0; executed.length = 0; };

  reset();
  let w = watch(); await flush();
  check('off: the made-up weather, nothing sent', same(w.seen, [null]) && calls.length === 0, [w.seen, calls]);
  settings.weather = 'real'; changed('weather'); await flush();
  check('real without a city: made-up weather and a warning', same(w.seen, [null, null]) && warnings.length === 1 &&
    /Set your city/.test(warnings[0]) && calls.length === 0, [w.seen, warnings, calls]);
  settings.location = 'La Paz'; changed('location'); await flush();
  const got = w.seen[w.seen.length - 1];
  check('a city: looked up, then the weather', calls.length === 2 && got && got.weather === 'snow' &&
    got.place === 'La Paz, Bolivia' && got.sunrise === 1767000000000, [calls, got]);
  check('cached for every window', store['capibaraPet.realWeather'] && store['capibaraPet.realWeather'].at === now &&
    store['capibaraPet.realWeather'].location === 'La Paz', store);
  changed('size'); await flush();
  check('unrelated settings: no update', calls.length === 2, calls);
  w.stop();

  reset(); now += 10 * 60 * 1000;
  w = watch(); await flush();
  check('another window within half an hour: the cache, nothing sent', calls.length === 0 &&
    w.seen.length === 1 && w.seen[0].weather === 'snow', [calls, w.seen]);
  w.stop();

  reset(); now += 30 * 60 * 1000;
  w = watch(); await flush();
  check('older than half an hour: only the forecast again (the place is known)', calls.length === 1 &&
    /api\.open-meteo\.com\/v1\/forecast/.test(calls[0]), calls);
  w.stop();

  reset(); offline = true; now += 60 * 60 * 1000;
  w = watch(); await flush();
  check('offline, last weather an hour old: kept', w.seen.length === 1 && w.seen[0] && w.seen[0].weather === 'snow', w.seen);
  w.stop();
  reset(); now += 7 * 60 * 60 * 1000;
  w = watch(); await flush();
  check('offline for hours: the made-up weather', same(w.seen, [null]), w.seen);
  w.stop();
  offline = false;

  reset(); settings.location = 'Atlantis'; answer = 'Open Settings';
  w = watch(); await flush();
  check('city not found: made-up weather and a warning', same(w.seen, [null]) && warnings.length === 1 &&
    /couldn't find "Atlantis"/.test(warnings[0]), [w.seen, warnings]);
  check('the warning opens the setting', same(executed, [['workbench.action.openSettings', 'capibaraPet.location']]), executed);
  w.stop(); answer = undefined;

  reset(); settings.location = 'La Paz'; settings.enabled = false;
  w = watch(); await flush();
  check('pet off: nothing sent', same(w.seen, [null]) && calls.length === 0, [w.seen, calls]);
  w.stop();

  console.log(fails ? `\nweather: ${fails} FAILED` : '\nweather: all passed');
  process.exit(fails ? 1 : 0);
})();
