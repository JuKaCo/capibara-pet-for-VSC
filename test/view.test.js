// Unit test for the view wiring in src/extension.ts: the webview only reloads when the
// page would change, a page loaded while hidden starts paused, the Switch Pet / Toggle
// commands write their setting where it takes effect, and errors scare the pet once per
// file. No build, no VS Code needed.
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

  console.log(fails ? `\nview: ${fails} FAILED` : '\nview: all passed');
  process.exit(fails ? 1 : 0);
})();
