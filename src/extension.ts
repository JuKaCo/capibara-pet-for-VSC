import * as vscode from 'vscode';
import { watchGit, watchTasks } from './reactions';
import { LiveWeather, watchRealWeather } from './weather';

// Capibara Pet — a mascot living in a docked panel (webview).
// Spritesheet animation with CSS steps() (flicker-free). Drag the panel to the
// secondary side bar to pin it in a corner.
// States:
//   walk      strolls around (default)
//   run       runs while you type
//   jump      hops when you change line
//   celebrate cheers when you save (or when a debug session starts)
//   scared    gets scared if the file has errors
//   coffee    sips coffee during medium pauses
//   sleep     sleeps after a long pause (pixel "z"s float up from the stage)
//   swim      on some breaks it goes for a swim in the lake instead of its coffee
//             (or on command); any editor activity brings it back out
//   eat       munches a watermelon slice (the Feed command)
// Optional: a baby capybara that follows it, fur colour variants, 8-bit sounds.
// Or pick the Andean condor (capibaraPet.pet): it soars over the Illimani in its own
// habitat, perches on a rock to sunbathe and sleep, and spreads its wings to celebrate.
// Click the capybara -> it hops and a pixel heart floats up. The animation pauses
// when the view is hidden, and it respects the user's prefers-reduced-motion setting.
// The stage (day/night scenery, shadow and particles) is procedural pixel art drawn
// by media/pixelart.js on low-res canvases; the pet moves on the same pixel grid.
// The pet's behaviour (moods, moves, clicks, drags, messages) lives in media/pet.js;
// this file builds the page around it: settings, sprite CSS and the security policy.
// The webview reports its mood back so a status bar item can mirror it; speech
// bubbles, the pet's name, and typing-intensity speed are all configurable.

// Sprite cells are SPRITE_GRID x SPRITE_GRID pixel art (made with tools/pixelize.py).
const SPRITE_GRID = 42;

// Fur variants: media/fur/<name>/ holds the recoloured sheets (tools/furs.py);
// these four tones also colour the swimmer and the baby drawn by pixelart.js.
const FURS: { [name: string]: { f: string; h: string; s: string; d: string } } = {
  classic: { f: '#c86e3d', h: '#f08952', s: '#8e4d35', d: '#7c3f2b' },
  chocolate: { f: '#7a4a32', h: '#9c6648', s: '#553222', d: '#45281c' },
  golden: { f: '#d9a050', h: '#f4c474', s: '#a87434', d: '#8a5c28' },
  cream: { f: '#e6d3bc', h: '#fbeedd', s: '#c2ab92', d: '#a88e86' },
  ash: { f: '#8c8782', h: '#aba6a0', s: '#67635f', d: '#55514d' },
};

// The condor: finer pixel art (84×84 cells, made by tools/condor.py from art/condor/).
// `head` is the top-centre of its head in each pose (for hats and effects); `glide`
// is the level-wings frame of `fly`, held still.
const CONDOR_GRID = 84;
const CONDOR_POSES: { [pose: string]: { n: number; dur: number; head: [number, number] } } = {
  fly: { n: 4, dur: 0.48, head: [58, 34] },
  hop: { n: 4, dur: 0.6, head: [57, 36] },
  perch: { n: 2, dur: 1.8, head: [53, 28] },
  spread: { n: 2, dur: 0.5, head: [46, 37] },
  scared: { n: 2, dur: 0.24, head: [53, 19] },
  sunbathe: { n: 2, dur: 2.2, head: [51, 29] },
  sleep: { n: 2, dur: 2.4, head: [54, 31] },
};

interface SheetCfg { n: number; dur: number; }
const SHEETS: { [s: string]: SheetCfg } = {
  walk: { n: 4, dur: 0.72 },
  run: { n: 7, dur: 0.80 },
  jump: { n: 2, dur: 0.50 },
  celebrate: { n: 4, dur: 0.50 },
  scared: { n: 2, dur: 0.32 },
  coffee: { n: 2, dur: 1.40 },
  sleep: { n: 2, dur: 1.70 },
};

// Messages from commands that ask the pet to do something (kept for a page still loading).
const ORDERS = new Set(['pet', 'feed', 'swim']);

class CapibaraViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewId = 'capibaraPet.view';
  private view?: vscode.WebviewView;
  private sig = ''; // the current page without its nonce, to skip reloads that change nothing
  // Messages only reach a page that has loaded (it says 'ready'). An order given before
  // that (Pet, Feed, Swim: e.g. right after the view was shown) waits for it; the latest
  // one wins. Editor activity in the meantime is dropped: it's stale by then.
  private ready = false;
  private pending?: { type: string; text?: string };
  private weather: LiveWeather | null = null; // the real weather, re-sent to every new page
  public onState?: (s: string) => void;
  public onWorld?: (w: { mode: string; weather: string; season: string; holiday: string }) => void;

  constructor(private readonly extensionUri: vscode.Uri) {}

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')],
    };
    this.render(view.webview, true);
    // Closed (hidden from its menu, or the pet turned off): forget it until it's shown again.
    view.onDidDispose(() => { if (this.view === view) { this.view = undefined; this.ready = false; } });
    // Pause the animation loop while the view is not visible (saves CPU/battery).
    view.onDidChangeVisibility(() => this.notify(view.visible ? 'resume' : 'pause'));
    // The webview reports its current mood so the status bar can mirror it.
    view.webview.onDidReceiveMessage((m) => {
      if (m && m.type === 'ready' && this.view === view) {
        this.ready = true;
        if (!view.visible) { this.notify('pause'); } // a page (re)loaded while hidden starts paused
        if (this.weather) { this.post({ type: 'weather', w: this.weather }); }
        const order = this.pending;
        this.pending = undefined;
        if (order) { this.notify(order.type, order.text); }
      }
      if (m && m.type === 'state' && this.onState) { this.onState(m.s); }
      if (m && m.type === 'world' && this.onWorld) { this.onWorld(m.w); }
    });
  }

  // `text`, when given, replaces the default speech bubble of that reaction.
  notify(type: string, text?: string) {
    if (!this.post({ type, text }) && ORDERS.has(type)) { this.pending = { type, text }; }
  }

  // The real weather for the scenery, or null for its made-up one.
  setWeather(w: LiveWeather | null) {
    this.weather = w;
    this.post({ type: 'weather', w });
  }

  // Sends to the page if it's listening; false if it isn't (yet).
  private post(m: { type: string } & Record<string, unknown>): boolean {
    if (!this.view || !this.ready) { return false; }
    void this.view.webview.postMessage(m);
    return true;
  }

  // Rebuild the webview when settings or the theme change so size/speed/timings apply
  // live. Reloading resets the pet, so it only happens when the page would differ
  // (e.g. not for the status bar or reaction toggles, nor a theme change unless the
  // background follows the theme).
  refresh() {
    if (this.view) { this.render(this.view.webview, false); }
  }

  private render(webview: vscode.Webview, force: boolean) {
    const nonce = Array.from({ length: 32 }, () =>
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'[
        Math.floor(Math.random() * 62)
      ]).join('');
    const html = this.html(webview, nonce);
    const sig = html.split(nonce).join('');
    if (!force && sig === this.sig) { return; }
    this.sig = sig;
    this.ready = false; // until the new page says it's listening
    webview.html = html;
  }

  private uri(webview: vscode.Webview, file: string): string {
    return webview
      .asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', file))
      .toString();
  }

  private html(webview: vscode.Webview, nonce: string): string {
    const cfg = vscode.workspace.getConfiguration('capibaraPet');
    if (!cfg.get<boolean>('enabled', true)) {
      // Hidden: render an empty, locked-down document.
      return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">` +
        `<meta http-equiv="Content-Security-Policy" content="default-src 'none';"></head><body></body></html>`;
    }
    const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
    const DISP = Math.round(clamp(cfg.get<number>('size', 84), 40, 160));
    const speed = clamp(cfg.get<number>('speed', 1), 0.25, 3);
    const TICK = 70;
    // One "art pixel" = one sprite pixel on screen; the scenery, particles and the
    // movement grid all use it. Sizes that are multiples of SPRITE_GRID (42, 84,
    // 126) give whole screen pixels, so the art stays perfectly even.
    const condor = cfg.get<string>('pet', 'capybara') === 'condor';
    const GRID = condor ? CONDOR_GRID : SPRITE_GRID;
    const PX = DISP / GRID;
    // CSS offset of the sprite's feet from the stage bottom (they sit 2 px above the cell bottom).
    const FEET = 4 + PX * 2;
    const BPX = Math.max(1, Math.round(PX)); // bubble border/tail thickness
    const coffeeAfter = Math.round(clamp(cfg.get<number>('coffeeAfterSeconds', 6), 1, 600) * 1000 / TICK);
    const sleepAfter = Math.round(clamp(cfg.get<number>('sleepAfterSeconds', 15), 2, 3600) * 1000 / TICK);
    const states = Object.keys(SHEETS);
    const furName = FURS[cfg.get<string>('color', 'classic')] ? cfg.get<string>('color', 'classic') : 'classic';
    const sheet = (s: string) => this.uri(webview, (furName === 'classic' ? '' : `fur/${furName}/`) + s + '_sheet.png');

    const condorSheet = (pose: string) => this.uri(webview, `condor/${pose}_sheet.png`);
    const classes = condor
      ? Object.keys(CONDOR_POSES).map((pose) => {
        const { n, dur } = CONDOR_POSES[pose];
        return `.s-${pose}{background-image:url('${condorSheet(pose)}');background-size:${n * DISP}px ${DISP}px;` +
          `animation:play${n} ${dur}s steps(${n}) infinite;}`;
      }).join('\n  ') +
        // Gliding: the level-wings frame of the wing beat, held still.
        `\n  .s-glide{background-image:url('${condorSheet('fly')}');background-size:${4 * DISP}px ${DISP}px;background-position-x:-${DISP}px;}`
      : states.map((s) => {
        const { n, dur } = SHEETS[s];
        return `.s-${s}{background-image:url('${sheet(s)}');background-size:${n * DISP}px ${DISP}px;` +
          `animation:play${n} ${dur}s steps(${n}) infinite;}`;
      }).join('\n  ') +
        // Eating: the first walk frame, standing still (it nibbles by squashing a pixel).
        `\n  .s-eat{background-image:url('${sheet('walk')}');background-size:${SHEETS.walk.n * DISP}px ${DISP}px;}`;

    const sizes = Array.from(new Set(states.map((s) => SHEETS[s].n).concat([4, 2])));
    const keyframes = sizes.map((n) =>
      `@keyframes play${n}{from{background-position-x:0;}to{background-position-x:-${n * DISP}px;}}`
    ).join('\n  ');

    const name = (cfg.get<string>('name', '') || '').trim();
    const bubbles = cfg.get<boolean>('bubbles', true);
    const bgPref = cfg.get<string>('background', 'time');
    const sounds = cfg.get<boolean>('sounds', false);
    const world = {
      weather: cfg.get<string>('weather', 'auto'),
      seasons: cfg.get<boolean>('seasons', true),
      hemisphere: cfg.get<string>('hemisphere', 'auto'),
      baby: cfg.get<boolean>('baby', true), // the capybara's baby, or the condor's chick in its nest
      fur: FURS[furName],
      kind: condor ? 'condor' : 'capybara',
      habitat: condor ? 'andes' : 'lake',
      heads: condor ? Object.assign({ glide: CONDOR_POSES.fly.head },
        ...Object.keys(CONDOR_POSES).map((p) => ({ [p]: CONDOR_POSES[p].head }))) : undefined,
      shadowW: condor ? 0.22 : 0.34,
    };
    const k = vscode.window.activeColorTheme.kind;
    const isDark = k === vscode.ColorThemeKind.Dark || k === vscode.ColorThemeKind.HighContrast;
    const mode = bgPref === 'auto' ? (isDark ? 'night' : 'scene') : bgPref;
    // The scene/night scenery is painted by pixelart.js; these are just fallbacks.
    let stageBg = '';
    if (mode === 'scene' || mode === 'time') {
      stageBg = 'background:#93cbf4;';
    } else if (mode === 'sunset') {
      stageBg = 'background:#e6765e;';
    } else if (mode === 'night') {
      stageBg = 'background:#0c1330;';
    } else if (mode === 'solid') {
      stageBg = 'background:var(--vscode-sideBar-background, #1e1e1e);';
    }
    // 'time' is resolved in the webview from the local clock (and switches live).
    const sceneMode = ['time', 'scene', 'sunset', 'night'].indexOf(mode) >= 0;
    const floorCss = sceneMode ? '#floor{display:none;}' : '';
    // Settings for media/pet.js, read from a JSON block (`<` escaped so no value can
    // close the <script> element).
    const config = JSON.stringify({
      move: { walk: 1.2 * speed, run: 3.0 * speed },
      tick: TICK, coffeeAfter, sleepAfter, pet: DISP, px: PX, grid: GRID, feet: FEET,
      kind: condor ? 'condor' : 'capybara', speed, bubbles, sounds,
      mode: sceneMode ? mode : 'none', world,
    }).replace(/</g, '\\u003c');
    const esc = (t: string) =>
      t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy"
  content="default-src 'none'; img-src ${webview.cspSource}; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}';">
<style nonce="${nonce}">
  * { margin:0; padding:0; box-sizing:border-box; }
  html,body { width:100%; height:100%; background:transparent; overflow:hidden; }
  #stage { position:relative; width:100%; height:100%; min-height:96px; cursor:pointer; ${stageBg} }
  .pix { position:absolute; left:0; bottom:0; pointer-events:none; image-rendering:pixelated; }
  #scene { z-index:0; }
  #floor { position:absolute; left:0; right:0; bottom:0; height:2px; z-index:1;
    background:var(--vscode-editorIndentGuide-background, #ffffff22); }
  ${floorCss}
  #pet { position:absolute; bottom:4px; left:20px; width:${DISP}px; height:${DISP}px;
    z-index:2; cursor:grab; }
  #fx { z-index:3; }
  body.dragging, body.dragging #pet { cursor:grabbing; }
  #breath { width:100%; height:100%; transform-origin:bottom center; }
  /* Breathing grows exactly one art pixel, in hard steps (no smooth tweening). */
  #breath.breathing { animation:breathe 3.2s step-end infinite; }
  #sprite.chew { transform-origin:bottom center; transform:scaleY(${((DISP - PX) / DISP).toFixed(4)}); }
  @keyframes breathe { 0%{transform:scaleY(1);} 50%{transform:scaleY(${((DISP + PX) / DISP).toFixed(4)});} 100%{transform:scaleY(1);} }
  #sprite { width:100%; height:100%; background-repeat:no-repeat; image-rendering:pixelated; }
  /* Pixel speech bubble: square corners notched with box-shadows (8-bit border). */
  .bubble { position:absolute; z-index:4; margin-bottom:${BPX}px; padding:1px 6px; white-space:nowrap;
    font-family:var(--vscode-editor-font-family, monospace); font-size:11px; font-weight:bold;
    pointer-events:none; --bd:var(--vscode-editorHoverWidget-border, #454545);
    background:var(--vscode-editorHoverWidget-background, #252526);
    color:var(--vscode-editorHoverWidget-foreground, #dddddd);
    box-shadow:0 -${BPX}px 0 0 var(--bd), 0 ${BPX}px 0 0 var(--bd), -${BPX}px 0 0 0 var(--bd), ${BPX}px 0 0 0 var(--bd);
    animation:bubblePop 1.6s steps(2, end) forwards; }
  .bubble::after { content:''; position:absolute; left:50%; bottom:-${BPX * 2}px;
    width:${BPX}px; height:${BPX}px; background:var(--bd); }
  @keyframes bubblePop {
    0%{opacity:0;transform:translateX(-50%) translateY(${BPX * 2}px);}
    12%{opacity:1;transform:translateX(-50%) translateY(0);}
    82%{opacity:1;transform:translateX(-50%) translateY(0);}
    100%{opacity:0;transform:translateX(-50%) translateY(-${BPX * 2}px);} }
  body.paused #sprite { animation-play-state:paused; }
  @media (prefers-reduced-motion: reduce) { #sprite, .bubble { animation:none !important; } }
  ${classes}
  ${keyframes}
</style>
</head>
<body>
<div id="stage">
  <div id="pet" title="${esc(name)}"><div id="breath"><div id="sprite" class="s-${condor ? 'glide' : 'walk'}"></div></div></div>
  <div id="floor"></div>
</div>
<script nonce="${nonce}" src="${this.uri(webview, 'pixelart.js')}"></script>
${sounds ? `<script nonce="${nonce}" src="${this.uri(webview, 'chiptune.js')}"></script>` : ''}
<script id="pet-config" type="application/json">${config}</script>
<script nonce="${nonce}" src="${this.uri(webview, 'pet.js')}"></script>
</body>
</html>`;
  }
}

const MOOD: { [s: string]: string } = {
  walk: '🚶', run: '🏃', jump: '🦘', celebrate: '🎉', scared: '😱', coffee: '☕', sleep: '😴', swim: '🏊', eat: '🍉',
};
// The condor's moods: soaring, flapping, sunbathing on its rock…
const CONDOR_MOOD: { [s: string]: string } = {
  walk: '🪶', run: '💨', jump: '💨', celebrate: '🎉', scared: '😱', coffee: '☀️', sleep: '😴',
};

// Writes a capibaraPet.* setting where it takes effect: in the workspace settings if
// the workspace already sets it (a user-level change would be overridden there),
// otherwise in the user settings.
async function setSetting(key: string, value: unknown) {
  const c = vscode.workspace.getConfiguration('capibaraPet');
  const inWorkspace = c.inspect(key)?.workspaceValue !== undefined;
  await c.update(key, value, inWorkspace ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
}

// Brings the pet's view up. With the pet hidden (capibaraPet.enabled off) the view itself
// is hidden too, so it offers to show the pet first. Resolves false if it stays hidden.
async function showView(): Promise<boolean> {
  if (!vscode.workspace.getConfiguration('capibaraPet').get<boolean>('enabled', true)) {
    const show = vscode.l10n.t('Show it');
    const pick = await vscode.window.showInformationMessage(vscode.l10n.t('Your pet is hidden.'), show);
    if (pick !== show) { return false; }
    await setSetting('enabled', true);
  }
  await vscode.commands.executeCommand('capibaraPet.view.focus');
  return true;
}

export function activate(context: vscode.ExtensionContext) {
  const provider = new CapibaraViewProvider(context.extensionUri);

  // Status bar item that mirrors the pet's current mood (click to focus the view).
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = 'capibaraPet.show';
  context.subscriptions.push(statusBar);

  let lastMood = 'walk', worldTip = '', realPlace = '';
  const updateStatusBar = (s: string) => {
    lastMood = s;
    const c = vscode.workspace.getConfiguration('capibaraPet');
    if (!c.get<boolean>('enabled', true) || !c.get<boolean>('statusBar', true)) {
      statusBar.hide();
      return;
    }
    const name = (c.get<string>('name', '') || '').trim();
    const condor = c.get<string>('pet', 'capybara') === 'condor';
    statusBar.text = condor ? `🦅 ${CONDOR_MOOD[s] || '🪶'}` : `🦫 ${MOOD[s] || '🚶'}`;
    statusBar.tooltip = `${name || (condor ? 'Condor' : 'Capibara Pet')} — ${s}${worldTip}`;
    statusBar.show();
  };
  provider.onState = updateStatusBar;
  // The tooltip also tells the weather and season of the pet's little world.
  let lastWorld: Parameters<NonNullable<typeof provider.onWorld>>[0] | undefined;
  provider.onWorld = (w) => {
    lastWorld = w;
    const sky: { [k: string]: string } = { clear: w.mode === 'night' ? '🌙' : '☀️', cloudy: '☁️', rain: '🌧️', storm: '⛈️', fog: '🌫️', snow: '❄️' };
    const season: { [k: string]: string } = { spring: '🌸', summer: '🌿', autumn: '🍂', winter: '⛄' };
    const holiday: { [k: string]: string } = { halloween: ' 🎃', christmas: ' 🎄', newyear: ' 🎆', willkakuti: ' 🌄' };
    // With the real weather: where it is, and where it comes from (Open-Meteo's CC BY licence).
    const where = realPlace ? ` in ${realPlace} (Open-Meteo)` : '';
    worldTip = w.mode === 'none' ? '' :
      ` · ${sky[w.weather] || ''} ${w.weather}${where} · ${season[w.season] || ''} ${w.season}${holiday[w.holiday] || ''}`;
    updateStatusBar(lastMood);
  };
  updateStatusBar(lastMood);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      CapibaraViewProvider.viewId,
      provider,
      { webviewOptions: { retainContextWhenHidden: true } }
    ),
    vscode.commands.registerCommand('capibaraPet.show', () => showView()),
    // These make sure the view is visible so the pet always reacts.
    vscode.commands.registerCommand('capibaraPet.pet', async () => {
      if (await showView()) { provider.notify('pet'); }
    }),
    vscode.commands.registerCommand('capibaraPet.swim', async () => {
      if (await showView()) { provider.notify('swim'); }
    }),
    vscode.commands.registerCommand('capibaraPet.feed', async () => {
      if (await showView()) { provider.notify('feed'); }
    }),
    vscode.commands.registerCommand('capibaraPet.switchPet', async () => {
      const c = vscode.workspace.getConfiguration('capibaraPet');
      await setSetting('pet', c.get<string>('pet', 'capybara') === 'condor' ? 'capybara' : 'condor');
      await showView();
    }),
    vscode.commands.registerCommand('capibaraPet.toggle', async () => {
      const c = vscode.workspace.getConfiguration('capibaraPet');
      await setSetting('enabled', !c.get<boolean>('enabled', true));
    })
  );

  let lastLine = -1;
  const errored = new Set<string>(); // files (URIs) that currently have errors
  const manualSaves = new Set<string>(); // files being saved by hand (Ctrl+S, Save All…)
  context.subscriptions.push(
    // Only real typing: edits to the document in the active editor. Output panels,
    // background documents of other extensions and dirty-state-only events don't count.
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length === 0 || e.document.uri.scheme === 'output') { return; }
      if (e.document !== vscode.window.activeTextEditor?.document) { return; }
      provider.notify('typing');
    }),
    // Only saves you make yourself (Ctrl+S, Save All…), not auto-save, and only once the
    // file was actually written: the reason is known before the save, the outcome after.
    vscode.workspace.onWillSaveTextDocument((e) => {
      const key = e.document.uri.toString();
      if (e.reason === vscode.TextDocumentSaveReason.Manual) { manualSaves.add(key); }
      else { manualSaves.delete(key); } // a failed manual save must not count for this one
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (manualSaves.delete(doc.uri.toString())) { provider.notify('celebrate'); }
    }),
    vscode.window.onDidChangeTextEditorSelection((e) => {
      const line = e.selections[0]?.active.line ?? -1;
      if (line !== lastLine) { lastLine = line; provider.notify('jump'); }
      else { provider.notify('poke'); }
    }),
    // Errors: it gets scared when the file you're on *enters* an error state. Tracked per
    // file, so switching tabs or diagnostics being re-published doesn't scare it again.
    vscode.languages.onDidChangeDiagnostics((e) => {
      const active = vscode.window.activeTextEditor?.document.uri.toString();
      const react = vscode.workspace.getConfiguration('capibaraPet').get<boolean>('reactToErrors', true);
      for (const uri of e.uris) {
        const key = uri.toString();
        const hasErrors = vscode.languages.getDiagnostics(uri)
          .some((d) => d.severity === vscode.DiagnosticSeverity.Error);
        if (react && hasErrors && !errored.has(key) && key === active) { provider.notify('scared'); }
        if (hasErrors) { errored.add(key); } else { errored.delete(key); }
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('capibaraPet')) { provider.refresh(); updateStatusBar(lastMood); }
    }),
    vscode.window.onDidChangeActiveColorTheme(() => provider.refresh()),
    vscode.debug.onDidStartDebugSession(() => {
      if (vscode.workspace.getConfiguration('capibaraPet').get<boolean>('reactToDebug', true)) {
        provider.notify('celebrate');
      }
    })
  );

  // Git (commit, push, conflicts, branches) and build/test results.
  const notify = (type: string, text?: string) => provider.notify(type, text);
  watchTasks(notify, context.subscriptions);
  void watchGit(notify, context.subscriptions);

  // The real weather (capibaraPet.weather "real"), for the scenery and the tooltip.
  watchRealWeather({
    state: context.globalState,
    lang: vscode.env.language,
    onChange: (w) => {
      realPlace = w ? w.place : '';
      provider.setWeather(w);
      if (lastWorld) { provider.onWorld?.(lastWorld); }
    },
  }, context.subscriptions);
}

export function deactivate() {}
