// Smoke test: runs the real webview for both pets across times of day and weathers in a
// headless browser, fires every reaction (typing, saving, errors, Git, petting, the easter
// egg, dragging, breaks and naps…) and fails on any JavaScript error or an empty scene.
//
//   npm test              (needs Chrome, Edge or Chromium; set CHROME_PATH to pick one)
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { renderHtml, findBrowser } = require('./harness');

const browser = findBrowser();
if (!browser) {
  // Locally it's optional; in CI a missing browser must not pass as a green run.
  console.log(`smoke: no Chrome/Edge/Chromium found (set CHROME_PATH) — ${process.env.CI ? 'FAILED' : 'skipped'}`);
  process.exit(process.env.CI ? 1 : 0);
}

const PETS = ['capybara', 'condor'];
const MODES = ['scene', 'sunset', 'night', 'transparent'];
const WEATHERS = ['clear', 'rain', 'snow', 'fog'];
const EVENTS = ['typing', 'jump', 'pet', 'celebrate', 'scared', 'swim', 'feed', 'poke', 'typing', 'celebrate'];

// Runs in the page: reports errors and whether the scene canvas has anything drawn. Under
// headless Chrome's virtual time, ResizeObserver and requestAnimationFrame only fire when
// a frame happens to be drawn, so stand-ins make them deterministic: the driver reports
// size changes itself, and animation frames become 16 ms timers.
const PROBE = `<script>
  window.__errs = [];
  window.addEventListener('error', (e) => window.__errs.push(e.message));
  window.__resized = [];
  window.ResizeObserver = class { constructor(cb) { window.__resized.push(cb); } observe() {} disconnect() {} };
  window.requestAnimationFrame = (f) => setTimeout(() => f(performance.now()), 16);
</script>`;
const DRIVER = `<script>
  // Make the random things (birds, ducks, llamas, dust devils, fireworks…) happen early.
  setTimeout(() => { const R = Math.random; let n = 0; Math.random = () => (n++ < 40 ? R() * 0.0003 : R()); }, 300);
  ${JSON.stringify(EVENTS)}.forEach((t, i) =>
    setTimeout(() => window.postMessage({ type: t, text: i % 3 ? '' : 'x' }, '*'), 800 + i * 900));
  setTimeout(() => { const st = document.getElementById('stage'); for (let i = 0; i < 5; i++) { st.click(); } }, 6000);
  setTimeout(() => { // mouse: the right button doesn't drag; a drag released outside the panel ends
    const p = document.getElementById('pet'), dragging = () => document.body.classList.contains('dragging');
    p.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 2 }));
    if (dragging()) { window.__errs.push('check: the right button started a drag'); }
    p.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 60, clientY: 60, buttons: 0 }));
    if (dragging()) { window.__errs.push('check: a drag released outside the panel did not end'); }
  }, 11000);
  setTimeout(() => { // resizing: the Andes (slow to build) wait for the size to settle; all end up the right size
    const cfg = JSON.parse(document.getElementById('pet-config').textContent);
    const st = document.getElementById('stage'), sc = document.getElementById('scene'), w0 = sc.width;
    const slow = cfg.kind === 'condor' && cfg.mode !== 'none';
    [700, 640, 600, 560].forEach((w, i) => setTimeout(() => { st.style.width = w + 'px'; window.__resized.forEach((cb) => cb([])); }, i * 50));
    setTimeout(() => { if (slow && sc.width !== w0) { window.__errs.push('check: the Andes were rebuilt mid-resize'); } }, 180);
    setTimeout(() => {
      const want = Math.ceil(st.clientWidth / cfg.px);
      if (sc.width !== want) { window.__errs.push('check: scenery ' + sc.width + ' px wide after resizing, want ' + want); }
    }, 900);
  }, 12500);
  setTimeout(() => { // drag the pet and drop it near the ground
    const p = document.getElementById('pet'), r = document.getElementById('stage').getBoundingClientRect();
    p.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: r.left + 120, clientY: r.bottom - 5, buttons: 1 }));
    window.dispatchEvent(new MouseEvent('mouseup'));
  }, 11500);
  setInterval(() => {
    const c = document.getElementById('scene');
    let drawn = 0;
    if (c && c.width > 1) {
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      for (let k = 3; k < d.length; k += 400) { if (d[k]) { drawn++; } }
    }
    document.body.setAttribute('data-result', JSON.stringify({ errors: [...new Set(window.__errs)], n: window.__errs.length, drawn }));
  }, 250);
</script>`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capibara-smoke-'));
let failed = 0, runs = 0;
for (const pet of PETS) {
  for (const background of MODES) {
    for (const weather of WEATHERS) {
      if (background === 'transparent' && weather !== 'clear') { continue; } // no scenery: weather is moot
      runs++;
      const file = path.join(dir, `${pet}-${background}-${weather}.html`);
      fs.writeFileSync(file, renderHtml({ pet, background, weather, coffeeAfterSeconds: 2, sleepAfterSeconds: 5 }, PROBE, DRIVER));
      let out = '';
      try {
        out = execFileSync(browser, ['--headless=new', '--disable-gpu', '--allow-file-access-from-files',
          ...(process.env.CI ? ['--no-sandbox'] : []), // CI runners (Ubuntu 24.04) block Chrome's sandbox
          `--user-data-dir=${path.join(dir, 'profile')}`, '--window-size=900,330', '--virtual-time-budget=16000',
          '--dump-dom', 'file:///' + file.replace(/\\/g, '/')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 120000 });
      } catch (e) { out = String(e.stdout || ''); }
      const m = out.match(/data-result="([^"]*)"/);
      const res = m ? JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&')) : null;
      const scenic = background !== 'transparent';
      const ok = res && res.n === 0 && (!scenic || res.drawn > 0);
      if (!ok) { failed++; }
      console.log(`${ok ? 'PASS' : 'FAIL'}  ${pet.padEnd(8)} ${background.padEnd(11)} ${weather.padEnd(5)}` +
        (ok ? '' : `  ${res ? `errors=${res.n} ${res.errors.join(' | ')} drawn=${res.drawn}` : 'no result (page did not run)'}`));
    }
  }
}
// The real weather (sent by the extension): the world follows it, the real sunset turns the
// light, and null brings the made-up weather back — on a day whose made-up weather is clear.
const REAL = `<script>
  window.__out = [];
  window.acquireVsCodeApi = () => ({ postMessage: (m) => window.__out.push(m) });
  const D = Date, fixed = new D(2026, 0, 10, 12, 0).getTime(); // noon
  Date = class extends D { constructor(...a) { super(...(a.length ? a : [fixed + (performance.now() | 0)])); } static now() { return fixed + (performance.now() | 0); } };
</script>`;
const REAL_DRIVER = DRIVER + `<script>
  const H = 3600e3, noon = Date.now(), last = () => window.__out.filter((m) => m.type === 'world').pop();
  const want = (label, f) => { const w = last(); if (!w || !f(w.w)) { window.__errs.push('check: ' + label + ' ' + JSON.stringify(w && w.w)); } };
  setTimeout(() => window.postMessage({ type: 'weather', w: { weather: 'snow', sunrise: noon - 5 * H, sunset: noon + 5 * H, place: 'X' } }, '*'), 500);
  setTimeout(() => want('the real snow', (w) => w.weather === 'snow' && w.mode === 'scene'), 1500);
  setTimeout(() => window.postMessage({ type: 'weather', w: { weather: 'storm', sunrise: noon - 10 * H, sunset: noon - 2 * H, place: 'X' } }, '*'), 2000);
  setTimeout(() => want('a real night after the real sunset', (w) => w.weather === 'storm' && w.mode === 'night'), 3000);
  setTimeout(() => window.postMessage({ type: 'weather', w: { weather: 'hail' } }, '*'), 3500);
  setTimeout(() => want('an unknown sky: the made-up weather', (w) => w.weather !== 'hail' && w.mode === 'scene'), 4500);
  setTimeout(() => window.postMessage({ type: 'weather', w: null }, '*'), 5000);
  setTimeout(() => want('null: the made-up weather and fixed hours', (w) => w.weather !== 'storm' && w.mode === 'scene'), 6000);
</script>`;
for (const pet of PETS) {
  runs++;
  const file = path.join(dir, `${pet}-real.html`);
  fs.writeFileSync(file, renderHtml({ pet, background: 'time', weather: 'real', coffeeAfterSeconds: 2, sleepAfterSeconds: 5 }, PROBE + REAL, REAL_DRIVER));
  let out = '';
  try {
    out = execFileSync(browser, ['--headless=new', '--disable-gpu', '--allow-file-access-from-files',
      ...(process.env.CI ? ['--no-sandbox'] : []),
      `--user-data-dir=${path.join(dir, 'profile')}`, '--window-size=900,330', '--virtual-time-budget=16000',
      '--dump-dom', 'file:///' + file.replace(/\\/g, '/')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 120000 });
  } catch (e) { out = String(e.stdout || ''); }
  const m = out.match(/data-result="([^"]*)"/);
  const res = m ? JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&')) : null;
  const ok = res && res.n === 0 && res.drawn > 0;
  if (!ok) { failed++; }
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${pet.padEnd(8)} ${'time'.padEnd(11)} real ` +
    (ok ? '' : `  ${res ? `errors=${res.n} ${res.errors.join(' | ')} drawn=${res.drawn}` : 'no result (page did not run)'}`));
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\nsmoke: ${runs - failed}/${runs} passed`);
process.exit(failed ? 1 : 0);
