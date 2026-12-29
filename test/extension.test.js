// Unit test for src/extension.ts, run against a fake `vscode` (test/harness.js) — no
// build, no VS Code needed. It checks how editor events reach the pet (typing, saves,
// cursor moves, errors, debugging), the commands, the status bar, pausing while hidden,
// and that the webview only reloads when the page would change.
'use strict';
const { mountView } = require('./harness');

let fails = 0;
const check = (label, ok, detail) => {
  if (!ok) { fails++; }
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (ok || detail === undefined ? '' : `  ${JSON.stringify(detail)}`));
};

(async () => {
  // --- reloads
  const settings = {};
  const m = mountView(settings);
  const config = () => m.on.config({ affectsConfiguration: () => true });
  check('first load', m.loads() === 1, m.loads());
  settings.reactToGit = false; settings.statusBar = false; config();
  check('status bar / reaction settings: no reload', m.loads() === 1, m.loads());
  m.vscode.window.activeColorTheme.kind = 1; m.on.theme();
  check('theme change with a scenic background: no reload', m.loads() === 1, m.loads());
  settings.size = 126; config();
  check('size change reloads', m.loads() === 2, m.loads());
  settings.name = 'Kapi'; config();
  check('name change reloads', m.loads() === 3, m.loads());
  settings.background = 'auto'; config();
  check('background change reloads', m.loads() === 4, m.loads());
  m.vscode.window.activeColorTheme.kind = 2; m.on.theme();
  check('theme change with background "auto" reloads', m.loads() === 5, m.loads());
  m.on.theme();
  check('same theme again: no reload', m.loads() === 5, m.loads());

  // --- a page loaded while the view is hidden starts paused
  m.view.visible = false; m.on.message({ type: 'ready' });
  check('ready while hidden: paused', m.posted.some((p) => p.type === 'pause'), m.posted);
  m.posted.length = 0; m.view.visible = true; m.on.message({ type: 'ready' });
  check('ready while visible: not paused', m.posted.length === 0, m.posted);

  // --- commands write where the setting takes effect
  const user = mountView({});
  await user.commands['capibaraPet.switchPet']();
  await user.commands['capibaraPet.toggle']();
  check('user-level settings: written globally', JSON.stringify(user.updates) ===
    JSON.stringify([['pet', 'condor', 1], ['enabled', false, 1]]), user.updates);
  const ws = mountView({ pet: 'condor', enabled: true }, { pet: 'condor', enabled: true });
  await ws.commands['capibaraPet.switchPet']();
  await ws.commands['capibaraPet.toggle']();
  check('workspace-level settings: written to the workspace', JSON.stringify(ws.updates) ===
    JSON.stringify([['pet', 'capybara', 2], ['enabled', false, 2]]), ws.updates);

  // --- errors: scared when the file you're on enters an error state, tracked per file
  const d = mountView({});
  const uri = (p) => ({ toString: () => 'file:///' + p });
  const A = uri('a.ts'), B = uri('b.ts');
  const ERR = [{ severity: 0 }], WARN = [{ severity: 1 }];
  const focus = (u) => { d.vscode.window.activeTextEditor = { document: { uri: u } }; };
  const diag = (...uris) => { d.posted.length = 0; d.on.diagnostics({ uris }); return d.posted.filter((p) => p.type === 'scared').length; };
  focus(A); d.diagnostics[A] = WARN;
  check('warnings only: calm', diag(A) === 0);
  d.diagnostics[A] = ERR;
  check('active file gets an error: scared', diag(A) === 1);
  check('same errors re-published: no repeat', diag(A) === 0);
  d.diagnostics[B] = ERR;
  check('error in another file: calm', diag(B) === 0);
  focus(B); d.diagnostics[B] = []; diag(B); focus(A);
  check('back to a file that already had errors: no repeat', diag(A) === 0);
  d.diagnostics[A] = []; diag(A); d.diagnostics[A] = ERR;
  check('fixed, then broken again: scared', diag(A) === 1);
  d.diagnostics[A] = []; diag(A);
  d.vscode.workspace.getConfiguration().update('reactToErrors', false); d.diagnostics[A] = ERR;
  check('reactToErrors off: calm', diag(A) === 0);

  // --- editor events -> messages to the pet
  const e = mountView({});
  const sent = (fire) => { e.posted.length = 0; fire(); return e.posted.map((p) => p.type); };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const doc = { uri: { scheme: 'file', toString: () => 'file:///a.ts' } };
  const other = { uri: { scheme: 'file', toString: () => 'file:///b.ts' } };
  const out = { uri: { scheme: 'output', toString: () => 'output:git' } };
  e.vscode.window.activeTextEditor = { document: doc };
  const edit = (document, changes = [{}]) => () => e.on.textChange({ document, contentChanges: changes });
  let got = sent(edit(doc));
  check('typing in the active editor: typing', same(got, ['typing']), got);
  got = sent(edit(doc, []));
  check('dirty-state-only change: ignored', same(got, []), got);
  got = sent(edit(other));
  check('change in a background document: ignored', same(got, []), got);
  e.vscode.window.activeTextEditor = { document: out };
  got = sent(edit(out));
  check('output panel: ignored', same(got, []), got);
  e.vscode.window.activeTextEditor = { document: doc };

  const willSave = (reason) => e.on.willSave({ document: doc, reason });
  const didSave = () => e.on.didSave(doc);
  got = sent(() => { willSave(1); didSave(); });
  check('manual save: celebrate', same(got, ['celebrate']), got);
  got = sent(() => { willSave(2); didSave(); willSave(3); didSave(); });
  check('auto-save (after delay / focus out): ignored', same(got, []), got);
  got = sent(() => willSave(1));
  check('manual save not written yet (or failed): no celebration', same(got, []), got);
  got = sent(() => { willSave(2); didSave(); });
  check('…and the next auto-save of that file still does not count', same(got, []), got);

  const select = (line) => () => e.on.selection({ selections: [{ active: { line } }] });
  got = [select(3), select(3), select(7)].map((f) => sent(f)[0]);
  check('cursor: new line jumps, same line pokes', same(got, ['jump', 'poke', 'jump']), got);

  got = sent(() => e.on.debug());
  check('debug session: celebrate', same(got, ['celebrate']), got);
  e.vscode.workspace.getConfiguration().update('reactToDebug', false);
  got = sent(() => e.on.debug());
  check('reactToDebug off: ignored', same(got, []), got);

  // --- commands and visibility
  for (const c of ['pet', 'feed', 'swim']) {
    e.posted.length = 0; await e.commands['capibaraPet.' + c]();
    check(`command ${c}: ${c}`, same(e.posted.map((p) => p.type), [c]), e.posted);
  }
  e.view.visible = false; got = sent(() => e.on.visibility());
  e.view.visible = true; got = got.concat(sent(() => e.on.visibility()));
  check('hidden pauses, shown resumes', same(got, ['pause', 'resume']), got);

  // --- a closed view (hidden from its menu, or the pet turned off) gets no more messages
  e.on.dispose();
  got = sent(edit(doc));
  check('disposed view: nothing posted', same(got, []), got);

  // --- with the pet hidden, the commands offer to show it first
  const off = mountView({ enabled: false });
  await off.commands['capibaraPet.pet']();
  check('pet hidden: asks first', same(off.messages.shown, [['Your pet is hidden.', 'Show it']]), off.messages.shown);
  check('…dismissed: stays hidden, nothing sent', off.updates.length === 0 && off.executed.length === 0 &&
    off.posted.length === 0, { updates: off.updates, executed: off.executed, posted: off.posted });
  off.messages.answer = 'Show it';
  await off.commands['capibaraPet.feed']();
  check('…"Show it": turned on, view focused, fed', same(off.updates, [['enabled', true, 1]]) &&
    same(off.executed, ['capibaraPet.view.focus']) && same(off.posted.map((p) => p.type), ['feed']),
    { updates: off.updates, executed: off.executed, posted: off.posted });
  const on = mountView({});
  await on.commands['capibaraPet.show']();
  check('pet shown: no question, just focus', on.messages.shown.length === 0 &&
    same(on.executed, ['capibaraPet.view.focus']), on.messages.shown);

  // --- an order given while the page is loading waits for it (the latest wins); editor
  // activity meanwhile is stale and dropped
  const ld = mountView({}, {}, { manualReady: true });
  const types = () => ld.posted.map((p) => p.type);
  const cursor = (line) => ld.on.selection({ selections: [{ active: { line } }] });
  await ld.commands['capibaraPet.swim']();
  await ld.commands['capibaraPet.feed']();
  cursor(4);
  check('loading: nothing sent yet', ld.posted.length === 0, ld.posted);
  ld.on.message({ type: 'ready' });
  check('ready: the latest order arrives, stale activity dropped', same(types(), ['feed']), types());
  ld.posted.length = 0; cursor(9);
  check('after ready: messages go straight through', same(types(), ['jump']), types());
  ld.posted.length = 0;
  await ld.vscode.workspace.getConfiguration().update('size', 126); // reloads the page
  await ld.commands['capibaraPet.pet']();
  check('reloading: the order waits again', ld.posted.length === 0, ld.posted);
  ld.view.visible = false; ld.on.message({ type: 'ready' });
  check('reloaded while hidden: paused, then the order', same(types(), ['pause', 'pet']), types());

  // --- status bar: mirrors the mood, the name and the pet's little world
  const sb = mountView({ name: 'Kapi' });
  check('status bar shown at start', sb.statusBar.visible && sb.statusBar.text === '🦫 🚶', sb.statusBar);
  sb.on.message({ type: 'state', s: 'sleep' });
  check('mood: sleep', sb.statusBar.text === '🦫 😴' && sb.statusBar.tooltip.startsWith('Kapi — sleep'), sb.statusBar);
  sb.on.message({ type: 'world', w: { mode: 'scene', weather: 'rain', season: 'winter', holiday: 'christmas' } });
  check('tooltip: weather, season, holiday', / rain .* winter 🎄$/.test(sb.statusBar.tooltip), sb.statusBar.tooltip);
  const sbCfg = sb.vscode.workspace.getConfiguration();
  await sbCfg.update('pet', 'condor'); sb.on.config({ affectsConfiguration: () => true });
  check('condor: its own icons', sb.statusBar.text === '🦅 😴', sb.statusBar.text);
  await sbCfg.update('statusBar', false); sb.on.config({ affectsConfiguration: () => true });
  check('statusBar off: hidden', !sb.statusBar.visible);

  // --- the real weather: sent to the page (now, and again to every new page), named in the
  // tooltip; it isn't an order, so it doesn't wait in place of one
  const rw = mountView({ weather: 'real' }, {}, { manualReady: true });
  const snow = { weather: 'snow', sunrise: 1, sunset: 2, place: 'La Paz, Bolivia' };
  rw.weather(snow);
  await rw.commands['capibaraPet.feed']();
  rw.on.message({ type: 'ready' });
  check('ready: the weather, then the order', same(rw.posted.map((p) => p.type), ['weather', 'feed']) &&
    rw.posted[0].w === snow, rw.posted);
  rw.on.message({ type: 'world', w: { mode: 'scene', weather: 'snow', season: 'winter', holiday: '' } });
  check('tooltip: where the real weather is', / snow in La Paz, Bolivia \(Open-Meteo\)/.test(rw.statusBar.tooltip), rw.statusBar.tooltip);
  rw.posted.length = 0; rw.weather(null);
  check('back to the made-up weather: sent, tooltip without a place', same(rw.posted, [{ type: 'weather', w: null }]) &&
    !/Open-Meteo/.test(rw.statusBar.tooltip), [rw.posted, rw.statusBar.tooltip]);
  rw.weather(snow);
  rw.posted.length = 0;
  await rw.vscode.workspace.getConfiguration().update('size', 126); // a new page
  rw.on.message({ type: 'ready' });
  check('a new page gets the weather again', same(rw.posted.map((p) => p.type), ['weather']), rw.posted);

  console.log(fails ? `\nextension: ${fails} FAILED` : '\nextension: all passed');
  process.exit(fails ? 1 : 0);
})();
