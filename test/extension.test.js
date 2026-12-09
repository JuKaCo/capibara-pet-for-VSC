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

  const save = (reason) => () => e.on.willSave({ document: doc, reason });
  got = sent(save(1));
  check('manual save: celebrate', same(got, ['celebrate']), got);
  got = sent(save(2)).concat(sent(save(3)));
  check('auto-save (after delay / focus out): ignored', same(got, []), got);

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

  console.log(fails ? `\nextension: ${fails} FAILED` : '\nextension: all passed');
  process.exit(fails ? 1 : 0);
})();
