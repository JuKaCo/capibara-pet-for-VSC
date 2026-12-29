// The pet itself: its moods, strolls, breaks, swims and meals (the capybara) or its
// flight (the condor), and how it reacts to the editor, clicks and drags. It runs in the
// webview after media/pixelart.js (the stage) and, with sounds on, media/chiptune.js.
// Its settings come from the page: the #pet-config JSON block written by src/extension.ts.
(function () {
  'use strict';

  const CFG = JSON.parse(document.getElementById('pet-config').textContent);
  const MOVE = CFG.move;                 // walk/run speed (CSS px per tick)
  const TICK = CFG.tick;                 // ms per tick
  const COFFEE_AFTER = CFG.coffeeAfter;  // inactivity ticks -> coffee break
  const SLEEP_AFTER = CFG.sleepAfter;    // inactivity ticks -> falls asleep
  const PET = CFG.pet;                   // sprite size on screen (CSS px)
  const BUBBLES = CFG.bubbles;
  const PETS = ['hi!', 'hee!', '♥'];
  const PX = CFG.px;   // art pixel: the pet snaps to this grid, like the scenery
  const KIND = CFG.kind;
  const SPEED = CFG.speed;
  const SOUNDS = CFG.sounds;
  const sfx = (n) => { if (SOUNDS && window.Chiptune) { window.Chiptune.play(n); } };

  const vscodeApi = acquireVsCodeApi();
  const pet = document.getElementById('pet');
  const breath = document.getElementById('breath');
  const sprite = document.getElementById('sprite');
  const stage = document.getElementById('stage');
  const REDUCED = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const snap = (v) => Math.round(v / PX) * PX;
  const pix = window.PixelArt.create({
    stage, px: PX, pet: PET, grid: CFG.grid, base: 4, feet: CFG.feet,
    mode: CFG.mode, reduced: REDUCED, ...CFG.world,
    onWorld: (w) => vscodeApi.postMessage({ type: 'world', w: w }),
    sfx: sfx,
  });

  let x = 20, dir = 1;
  let inactivity = 0, runFor = 0, celebrateFor = 0, scaredFor = 0, jumpFor = 0, typeRate = 0;
  let lastState = '', frameN = 0, lastP = null;

  // Swimming: when a break starts it sometimes heads for the lake instead of its
  // coffee (once per break); any editor activity brings it back out, dripping.
  const SWIM_CHANCE = 0.45;
  let swim = null, rolledSwim = false, shakeFor = 0;
  const clicks = []; // recent clicks, for the mandarin easter egg

  // Feeding: a watermelon slice drops in front of it, it walks over and eats it.
  let meal = null;

  // Idle micro-behaviour (no new sprites): while strolling it occasionally stops
  // for a moment, sometimes looking the other way; it "breathes" while standing.
  let pauseFor = 0, look = 0, walkTimer = randWalk();
  let dragging = false, moved = false; // drag-to-move state
  function randWalk() { return 180 + Math.floor(Math.random() * 260); } // ticks between pauses
  function randPause() { return 24 + Math.floor(Math.random() * 46); }  // ticks standing still

  function active() { inactivity = 0; rolledSwim = false; }

  function goSwim() {
    const lake = pix.lake();
    if (!lake || REDUCED || swim || meal || dragging) { return false; }
    // Walk to a spot in front of the water, near where it already is.
    const target = Math.min(lake.to, Math.max(lake.from, x + (Math.random() - 0.5) * PET));
    swim = { phase: 'go', target: target, left: 0 };
    return true;
  }

  function leaveWater() {
    if (!swim) { return; }
    if (swim.phase === 'in') {
      const out = pix.swimEnd();
      if (out) {
        x = Math.min(Math.max(0, stage.clientWidth - PET), Math.max(0, out.x));
        dir = out.face > 0 ? 1 : -1;
      }
      pet.style.visibility = '';
      shakeFor = 14; // shakes the water off
    }
    swim = null;
  }

  const inWater = () => !!swim && swim.phase === 'in';

  function goFeed() {
    leaveWater();
    stopMeal();
    const w = stage.clientWidth, cx = x + PET / 2;
    let side = dir, fx = cx + side * PET * 0.9; // in front of it, or behind if there's no room
    if (fx < PET * 0.2 || fx > w - PET * 0.2) { side = -side; fx = cx + side * PET * 0.9; }
    fx = Math.min(w - 8, Math.max(8, fx));
    pix.dropFood(fx);
    // Stand with the mouth (col ~36 of 42 facing right) at the slice.
    const target = side > 0 ? fx - PET * 0.86 : fx - PET * 0.14;
    meal = { phase: 'wait', side: side, target: Math.min(Math.max(0, w - PET), Math.max(0, target)), t: 0 };
  }

  function stopMeal() {
    if (meal) { pix.dropFoodNow(); meal = null; }
  }

  function state() {
    if (celebrateFor > 0) return 'celebrate';
    if (scaredFor > 0) return 'scared';
    if (jumpFor > 0) return 'jump';
    if (runFor > 0) return 'run';
    if (meal) return meal.phase === 'eat' ? 'eat' : 'walk';
    if (swim) return inWater() ? 'swim' : 'walk';
    if (inactivity > SLEEP_AFTER) return 'sleep';
    if (inactivity > COFFEE_AFTER) return 'coffee';
    return 'walk';
  }

  function tick() {
    inactivity++;
    if (runFor>0) runFor--; if (celebrateFor>0) celebrateFor--;
    if (scaredFor>0) scaredFor--; if (jumpFor>0) jumpFor--;
    if (typeRate > 0) { typeRate = Math.max(0, typeRate - 0.12); }
    if (shakeFor > 0) { shakeFor--; }
    const intensity = Math.min(1, typeRate / 8);
    if (meal) {
      if (meal.phase === 'wait' && pix.foodLanded()) { meal.phase = 'go'; }
      if (meal.phase === 'go') {
        const d = meal.target - x;
        if (Math.abs(d) <= 2 || REDUCED) { meal.phase = 'eat'; meal.t = 0; dir = meal.side; }
        else { dir = d > 0 ? 1 : -1; }
      } else if (meal.phase === 'eat' && ++meal.t % 12 === 0) {
        sfx('nom');
        if (pix.bite()) { meal = null; heart(); bubble('nom nom!'); }
      }
    }
    if (!rolledSwim && !swim && !meal && inactivity > COFFEE_AFTER) {
      rolledSwim = true;
      if (Math.random() < SWIM_CHANCE) { goSwim(); }
    }
    if (swim && swim.phase === 'go') {
      const d = swim.target - x;
      if (Math.abs(d) <= 2) {
        if (pix.swimStart({ x: snap(x), face: dir })) {
          swim.phase = 'in';
          swim.left = 220 + Math.floor(Math.random() * 200); // ~15-30 s in the water
          pet.style.visibility = 'hidden';
        } else { swim = null; }
      } else { dir = d > 0 ? 1 : -1; }
    } else if (inWater() && (!pix.swimming() || --swim.left <= 0)) {
      leaveWater();
    }
    const s = state();
    if (s !== lastState) {
      sprite.className = 's-' + s;
      lastState = s;
      vscodeApi.postMessage({ type: 'state', s: s });
      if (s === 'sleep') bubble('zzz');
      else if (s === 'coffee') bubble('☕');
    }

    // While strolling, take the occasional break (and maybe glance around).
    let standing = false;
    if (s === 'walk' && !REDUCED && !swim && !meal) {
      if (pauseFor > 0) { pauseFor--; standing = true; }
      else if (--walkTimer <= 0) {
        pauseFor = randPause(); walkTimer = randWalk(); standing = true;
        look = Math.random() < 0.6 ? pauseFor : 0;
      }
    } else { pauseFor = 0; look = 0; }
    if (look > 0) { look--; }

    const waiting = !!meal && meal.phase === 'wait'; // watches the slice fall
    let mv = (REDUCED || standing || waiting || dragging || inWater()) ? 0 : (MOVE[s] || 0);
    if (s === 'run' && mv > 0) { mv *= (1 + intensity); } // faster the faster you type
    if (meal && meal.phase === 'go') { mv *= 1.6; } // hurries to the watermelon
    if (mv > 0) {
      const max = Math.max(0, stage.clientWidth - PET);
      x += dir * mv;
      if (x >= max) { x = max; dir = -1; }
      if (x <= 0)   { x = 0;   dir = 1; }
    }
    const px = snap(x);
    pet.style.left = px + 'px';
    const face = (dir > 0 ? 1 : -1) * (look > 0 ? -1 : 1);
    // Scared: shiver sideways by one art pixel.
    frameN++;
    const shiver = (s === 'scared' || shakeFor > 0) && !REDUCED && !dragging && (frameN >> 1) % 2 ? PX : 0;
    pet.style.transform = 'translateX(' + shiver + 'px) scaleX(' + (face > 0 ? 1 : -1) + ')';

    // Breathe while calm and standing (paused stroll or coffee break).
    const calm = (s === 'walk' && standing) || s === 'coffee';
    breath.classList.toggle('breathing', calm && !REDUCED);
    sprite.classList.toggle('chew', s === 'eat' && !REDUCED && (frameN >> 2) % 2 === 0);

    // Scenery, shadow and particles follow the (snapped) pet.
    lastP = { x: px, face: face, state: s, moving: mv > 0 };
    pix.frame(lastP);
  }

  // ------------------------------------------------------------- the condor
  // It soars in slow circles (thermals) over the Andes and flaps when it climbs or
  // when you type; on a break it flies to its rock to sunbathe, then sleeps there;
  // it spreads its wings to celebrate, shoots up when scared, now and then lands on
  // the ground for a few hops, and can be dragged anywhere.
  const C = { mode: 'air', alt: -1, theta: 0, cx: -1, pose: 'glide', flap: 0, ground: 0, takeoff: 0 };
  // Taking off: wings open and a push upwards for a moment, then flapping.
  function takeOff() { C.mode = 'air'; C.flap = 18; C.takeoff = 6; }
  const FEET_OFF = CFG.feet - 4;          // feet above the cell's bottom edge
  const maxAlt = () => Math.max(0, stage.clientHeight - PET - 6);

  function condorTick() {
    inactivity++;
    if (runFor>0) runFor--; if (celebrateFor>0) celebrateFor--;
    if (scaredFor>0) scaredFor--; if (jumpFor>0) jumpFor--;
    if (shakeFor > 0) { shakeFor--; }
    const W = stage.clientWidth, perch = pix.perch();
    if (C.cx < 0) { C.cx = W / 2; C.alt = maxAlt() * 0.6; x = W / 2 - PET / 2; }
    const s = state();
    if (s !== lastState) {
      lastState = s;
      vscodeApi.postMessage({ type: 'state', s: s });
      if (s === 'sleep') bubble('zzz');
      else if (s === 'coffee') bubble('☀️');
    }
    let pose = 'glide', moving = false;
    const busy = s === 'run' || s === 'jump' || inactivity < 2;
    const rest = (s === 'coffee' || s === 'sleep') && !!perch && !REDUCED;
    if (dragging) {
      pose = C.alt > 6 ? 'fly' : 'perch';
    } else if (C.mode === 'perched' || C.mode === 'ground') {
      if (C.mode === 'ground' && --C.ground <= 0) { takeOff(); }
      if (C.mode === 'perched' && !rest && s !== 'celebrate' && s !== 'scared') { takeOff(); }
      const nest = C.mode === 'perched' ? pix.nest() : null; // perched, it looks after its chick
      if (nest) { dir = nest.x > x + PET / 2 ? 1 : -1; }
      if (C.mode === 'ground' && busy) { takeOff(); }
      if (C.mode === 'ground') { // still on the ground: a few clumsy hops now and then
        if ((C.ground >> 4) % 3 === 0 && !REDUCED) { x += dir * 0.7 * SPEED; moving = true; }
        if (x < 4 || x > W - PET - 4) { dir = -dir; }
      }
      pose = C.mode === 'air' ? 'spread' // just took off: wings open
        : s === 'sleep' ? 'sleep' : s === 'coffee' ? 'sunbathe' : s === 'celebrate' ? 'spread'
        : s === 'scared' ? 'scared' : moving ? 'hop' : 'perch';
    } else if (rest) { // fly to the rock and land on it
      const tx = perch.x - PET / 2, ta = perch.bottom - 4 - FEET_OFF;
      const dx = tx - x, da = ta - C.alt, d = Math.hypot(dx, da);
      const flare = d < 26 && !REDUCED, v = (flare ? 1.4 : 2.6) * SPEED; // brakes with open wings
      if (d <= v) { x = tx; C.alt = ta; C.mode = 'perched'; pose = 'perch'; }
      else {
        x += dx / d * v; C.alt += da / d * v; dir = dx >= 0 ? 1 : -1; moving = true;
        pose = flare ? 'spread' : da > 1 ? 'fly' : 'glide';
      }
    } else { // soaring in a thermal that drifts across the sky
      const fast = s === 'run', rx = Math.min(W * 0.32, 170), ry = Math.max(5, maxAlt() * 0.12);
      C.theta += (fast ? 0.05 : 0.02) * SPEED;
      C.cx += (W / 2 - C.cx) * 0.003 + Math.sin(C.theta * 0.11) * 0.4;
      const th = pix.thermal(); // a dust devil = rising air: it circles over it, higher
      if (th !== null && !fast) { C.cx += (th - C.cx) * 0.03; }
      const tx = C.cx + Math.cos(C.theta) * rx * (th !== null && !fast ? 0.6 : 1) - PET / 2;
      let ta = maxAlt() * (fast ? 0.42 : s === 'scared' ? 0.95 : th !== null ? 0.82 : 0.62) + Math.sin(C.theta) * ry;
      if (s === 'jump') { ta -= 8; }
      const nx = REDUCED ? x : x + (tx - x) * 0.08;
      const na = REDUCED ? C.alt : C.alt + (ta - C.alt) * (s === 'scared' ? 0.18 : 0.06);
      if (Math.abs(nx - x) > 0.05) { dir = nx > x ? 1 : -1; moving = true; }
      const climbing = na - C.alt > 0.35;
      x = nx; C.alt = na;
      if (C.takeoff > 0) { C.takeoff--; C.alt += 1.6 * SPEED; }
      if (C.flap > 0) { C.flap--; }
      else if (climbing && Math.random() < 0.04) { C.flap = 12 + Math.floor(Math.random() * 14); }
      pose = C.takeoff > 0 ? 'spread' : fast || s === 'scared' || s === 'jump' || s === 'celebrate' || C.flap > 0 ? 'fly' : 'glide';
      // Once in a while it comes down to the ground for a few hops.
      if (!fast && s === 'walk' && !REDUCED && Math.random() < 1 / 1400) { C.mode = 'landing'; }
    }
    if (C.mode === 'landing' && !dragging) {
      C.alt = Math.max(0, C.alt - (C.alt < 20 ? 0.9 : 1.6) * SPEED);
      pose = C.alt < 20 ? 'spread' : 'glide'; // flares its wings just before touching down
      if (C.alt <= 0) {
        C.mode = 'ground'; C.ground = 140 + Math.floor(Math.random() * 120);
        if (lastP) { pix.puff(lastP); } // a puff of dust as it lands
      }
      if (busy) { takeOff(); }
    }
    x = Math.min(Math.max(x, -PET * 0.15), W - PET * 0.85);
    C.alt = Math.min(Math.max(C.alt, 0), Math.max(maxAlt(), perch ? perch.bottom : 0));
    const px = snap(x), bottom = 4 + snap(C.alt);
    pet.style.left = px + 'px';
    pet.style.bottom = bottom + 'px';
    frameN++;
    const shiver = (pose === 'scared' || shakeFor > 0) && !REDUCED && (frameN >> 1) % 2 ? PX : 0;
    pet.style.transform = 'translateX(' + shiver + 'px) scaleX(' + (dir > 0 ? 1 : -1) + ')';
    if (pose !== C.pose) { sprite.className = 's-' + pose; C.pose = pose; }
    lastP = {
      x: px, face: dir, state: s, moving: moving, pose: pose, bottom: bottom, alt: C.alt,
      shadowAt: C.mode === 'perched' ? bottom : 4, // on the rock, or on the ground far below
    };
    pix.frame(lastP);
  }

  let timer = null;
  function start() { if (!timer) { timer = setInterval(KIND === 'condor' ? condorTick : tick, TICK); } }
  function stop() { if (timer) { clearInterval(timer); timer = null; } }
  start();
  // Click the pet: a little hop and a pixel heart floating up.
  function heart() { pix.heart(lastP || { x: snap(x), face: dir }); }

  // Small speech bubble above the pet (one at a time).
  let curBubble = null;
  function bubble(text) {
    if (!BUBBLES) { return; }
    if (curBubble) { curBubble.remove(); }
    const b = document.createElement('div');
    b.className = 'bubble';
    b.textContent = text;
    const sw = inWater() ? pix.swimmerAt() : null; // above the swimmer, if in the lake
    b.style.left = (sw ? sw.cx : snap(x + PET / 2)) + 'px';
    const up = KIND === 'condor' && lastP ? lastP.bottom - 4 - PET * 0.12 : 0; // above the bird, wherever it flies
    b.style.bottom = (sw ? sw.top + 6 : 8 + PET + up) + 'px';
    stage.appendChild(b);
    curBubble = b;
    setTimeout(() => { if (b === curBubble) { curBubble = null; } b.remove(); }, 1600);
  }

  // Click anywhere in the panel to pet the capybara (ignored right after a drag).
  // Five quick clicks: a mandarin on its head.
  stage.addEventListener('click', () => {
    if (moved) { moved = false; return; }
    active();
    const now = Date.now();
    clicks.push(now);
    while (clicks.length && now - clicks[0] > 3000) { clicks.shift(); }
    const yuzu = clicks.length >= 5;
    if (yuzu) { clicks.length = 0; pix.orange(); } // a mandarin — or, for the condor, a chullo
    sfx(yuzu ? 'yuzu' : 'pet');
    if (!inWater()) {
      leaveWater(); // cancels a walk to the lake
      if (!yuzu) { jumpFor = 9; } // no hop, so the mandarin lands right away
    }
    heart();
    bubble(yuzu ? (KIND === 'condor' ? 'chullo!' : 'yuzu!') : PETS[Math.floor(Math.random() * PETS.length)]);
  });

  // Drag the capybara horizontally with the mouse (the condor anywhere), left button only.
  pet.addEventListener('mousedown', (e) => {
    if (e.button !== 0) { return; }
    dragging = true; moved = false; active();
    document.body.classList.add('dragging');
    e.preventDefault();
  });
  // Ends a drag; `dropped` is false when the button was released outside the panel
  // (no mouseup reached us, and no click will follow either).
  function endDrag(dropped) {
    dragging = false;
    if (!dropped) { moved = false; }
    document.body.classList.remove('dragging');
    if (KIND === 'condor' && C.alt < 8) { C.mode = 'ground'; C.alt = 0; C.ground = 160; if (lastP) { pix.puff(lastP); } }
  }
  window.addEventListener('mousemove', (e) => {
    if (!dragging) { return; }
    if (e.buttons === 0) { endDrag(false); return; } // released outside the webview
    moved = true;
    const r = stage.getBoundingClientRect();
    const max = Math.max(0, stage.clientWidth - PET);
    x = Math.min(max, Math.max(0, e.clientX - r.left - PET / 2));
    pet.style.left = snap(x) + 'px';
    if (KIND === 'condor') {
      C.alt = Math.min(maxAlt(), Math.max(0, r.bottom - e.clientY - PET / 2));
      C.mode = 'air'; C.cx = x + PET / 2; C.theta = 0;
    }
  });
  window.addEventListener('mouseup', () => {
    if (dragging) { endDrag(true); }
  });

  window.addEventListener('message', (e) => {
    const m = e.data || {};
    // Pause/resume the loop when the view is hidden/shown (saves CPU).
    if (m.type === 'pause') { stop(); document.body.classList.add('paused'); return; }
    if (m.type === 'resume') { start(); document.body.classList.remove('paused'); return; }
    if (m.type === 'weather') { pix.live(m.w); return; } // the real weather (not editor activity)
    if (KIND === 'condor' && (m.type === 'swim' || m.type === 'feed')) { bubble('?'); return; }
    if (m.type === 'swim') { stopMeal(); if (!goSwim()) { bubble('?'); } return; }
    if (m.type === 'feed') { goFeed(); return; }
    if (m.type !== 'pet') { leaveWater(); stopMeal(); } // editor activity: out of the water / meal
    active();
    if (m.type === 'typing') { runFor = 38; typeRate = Math.min(10, typeRate + 1.5); }
    else if (m.type === 'celebrate') { celebrateFor = 26; bubble(m.text || 'yay!'); if (m.text) { sfx('fanfare'); } }
    else if (m.type === 'scared') { scaredFor = 24; bubble(m.text || 'uh-oh'); if (m.text) { sfx('oops'); } }
    else if (m.type === 'jump') { jumpFor = 9; if (m.text) { bubble(m.text); } }
    else if (m.type === 'pet') {
      if (!swim) { jumpFor = 9; }
      heart(); sfx('pet');
      bubble(PETS[Math.floor(Math.random() * PETS.length)]);
    }
  });

  // Listening: the extension now sends what's waiting (an order given while the page was
  // loading) and pauses us if the view is hidden.
  vscodeApi.postMessage({ type: 'ready' });
})();
