// Renders the extension's webview HTML outside VS Code (no build needed): the TypeScript
// source is transpiled in memory, `vscode` is stubbed with the given settings, and the
// result is a standalone page that loads the real media/ files.
'use strict';
const path = require('path');
const fs = require('fs');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const ts = require(path.join(ROOT, 'node_modules', 'typescript'));

let compiled = null;
function extensionModule(vscode, weather) {
  const origLoad = Module._load;
  Module._load = function (req, ...rest) {
    if (req === 'vscode') { return vscode; }
    if (req === './reactions') { return { watchGit() {}, watchTasks() {} }; }
    if (req === './weather') { return { watchRealWeather(o) { weather.onChange = o.onChange; } }; } // tested in weather.test.js
    return origLoad.call(this, req, ...rest);
  };
  try {
    if (!compiled) {
      const src = fs.readFileSync(path.join(ROOT, 'src', 'extension.ts'), 'utf8');
      compiled = ts.transpileModule(src, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
      }).outputText;
    }
    const m = new Module('extension');
    m.paths = Module._nodeModulePaths(ROOT);
    m._compile(compiled, path.join(ROOT, 'src', 'extension.js'));
    return m.exports;
  } finally {
    Module._load = origLoad;
  }
}

/**
 * Activates the extension against a fake `vscode` and resolves its view.
 * @param {object} settings   capibaraPet.* values; `update()` writes into it
 * @param {object} [workspace] capibaraPet.* values set at workspace level (for `inspect()`)
 * @param {object} [opts] `manualReady: true` to have the test send the page's 'ready'
 *   message itself (by default every page that runs the pet says it as soon as it loads)
 * @returns the fake `vscode`, the view, the registered event handlers and commands, the
 *   settings updates made ([key, value, target]), the messages posted to the webview, the
 *   diagnostics per URI (editable), the status bar item, the info messages shown (set
 *   `answer` to the button to pick), how many times the view's HTML was (re)loaded and
 *   `weather(w)`, which hands the extension a real weather (or null) as weather.ts would
 */
function mountView(settings, workspace = {}, opts = {}) {
  const on = {}, commands = {}, updates = [], posted = [], diagnostics = {};
  const messages = { shown: [], answer: undefined };
  const statusBar = { text: '', tooltip: '', visible: false, show() { this.visible = true; }, hide() { this.visible = false; } };
  const handler = (name) => (f) => { on[name] = f; return {}; };
  const vscode = {
    Uri: { joinPath: (b, ...p) => ({ p: path.join(b.p, ...p) }) },
    workspace: {
      getConfiguration: () => ({
        get: (k, d) => (k in settings ? settings[k] : d),
        inspect: (k) => ({ workspaceValue: workspace[k] }),
        update: async (k, v, target) => { // like VS Code: the change is announced
          settings[k] = v; updates.push([k, v, target]);
          if (on.config) { on.config({ affectsConfiguration: (s) => ('capibaraPet.' + k).startsWith(s) }); }
        },
      }),
      onDidChangeTextDocument: handler('textChange'), onWillSaveTextDocument: handler('willSave'),
      onDidSaveTextDocument: handler('didSave'),
      onDidChangeConfiguration: handler('config'),
    },
    window: {
      activeColorTheme: { kind: 2 },
      activeTextEditor: undefined,
      createStatusBarItem: () => statusBar,
      showInformationMessage: async (msg, ...items) => { messages.shown.push([msg, ...items]); return messages.answer; },
      onDidChangeTextEditorSelection: handler('selection'), onDidChangeActiveColorTheme: handler('theme'),
      registerWebviewViewProvider: (id, p) => { provider = p; return {}; },
    },
    ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3 },
    l10n: { t: (s) => s },
    StatusBarAlignment: {},
    TextDocumentSaveReason: { Manual: 1, AfterDelay: 2, FocusOut: 3 },
    commands: {
      registerCommand: (id, f) => { commands[id] = f; return {}; },
      executeCommand: async (id) => { executed.push(id); },
    },
    languages: {
      onDidChangeDiagnostics: handler('diagnostics'),
      getDiagnostics: (uri) => diagnostics[uri.toString()] || [],
    },
    DiagnosticSeverity: { Error: 0, Warning: 1 },
    debug: { onDidStartDebugSession: handler('debug') },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    env: { language: 'en' },
  };
  let provider = null, html = '', loads = 0;
  const executed = [], weather = {};
  extensionModule(vscode, weather).activate({ extensionUri: { p: ROOT }, subscriptions: [] });
  const view = {
    visible: true,
    webview: {
      cspSource: 'file:',
      asWebviewUri: (u) => 'file:///' + u.p.replace(/\\/g, '/'),
      get html() { return html; },
      set html(h) { html = h; loads++; pageLoaded(); },
      onDidReceiveMessage(f) { on.message = f; },
      postMessage(m) { posted.push(m); },
    },
    onDidChangeVisibility(f) { on.visibility = f; },
    onDidDispose(f) { on.dispose = f; },
  };
  // Like the real page: once loaded (and only if it runs the pet), it says it's listening.
  function pageLoaded() {
    if (!opts.manualReady && on.message && html.includes('pet-config')) { on.message({ type: 'ready' }); }
  }
  provider.resolveWebviewView(view);
  pageLoaded(); // the first page loads before the extension starts listening to it
  return { vscode, view, on, commands, executed, updates, posted, diagnostics, statusBar, messages, loads: () => loads,
    weather: (w) => weather.onChange(w) };
}

/**
 * @param {object} settings  capibaraPet.* values (e.g. { pet: 'condor', background: 'night' })
 * @param {string} [extraHead] HTML injected at the start of <head> (e.g. a Date override)
 * @param {string} [extraBody] HTML injected before </body> (test scripts)
 * @returns {string} the page
 */
function renderHtml(settings, extraHead = '', extraBody = '') {
  const { view } = mountView(settings);
  const stub = '<script>window.acquireVsCodeApi=()=>({postMessage(){}});</script>';
  return view.webview.html
    .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/s, '') // file:// test pages
    .replace('<head>', '<head>' + stub + extraHead)
    .replace('</body>', extraBody + '</body>');
}

// A headless Chromium-based browser to run the pages in.
function findBrowser() {
  if (process.env.CHROME_PATH) { return process.env.CHROME_PATH; }
  const candidates = process.platform === 'win32' ? [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ] : process.platform === 'darwin' ? [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ] : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
  return candidates.find((c) => fs.existsSync(c)) || null;
}

module.exports = { ROOT, mountView, renderHtml, findBrowser };
