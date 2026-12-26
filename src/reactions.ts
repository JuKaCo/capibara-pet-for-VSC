import * as vscode from 'vscode';

// Reactions to what happens around the code (not just in the editor):
//   Git    commit / push -> celebrate, merge conflict -> scared, branch switch -> hop
//   Tasks  a build or test task (or such a command typed in the terminal) that
//          finishes -> celebrate when it passes, scared when it fails
// Each reaction carries a short text for the speech bubble.

export type Notify = (type: string, text?: string) => void;

const enabled = (key: string) =>
  vscode.workspace.getConfiguration('capibaraPet').get<boolean>(key, true);

// --- Git ---------------------------------------------------------------------

// The few bits of the built-in Git extension API (vscode.git, API v1) we use.
interface GitBranch { name?: string; commit?: string; upstream?: unknown; ahead?: number; }
interface GitRepository {
  state: { HEAD?: GitBranch; mergeChanges: unknown[]; onDidChange: vscode.Event<void>; };
  onDidCommit?: vscode.Event<void>; // newer VS Code versions only
}
interface GitAPI {
  repositories: GitRepository[];
  onDidOpenRepository: vscode.Event<GitRepository>;
  onDidCloseRepository?: vscode.Event<GitRepository>;
}

export async function watchGit(notify: Notify, subs: vscode.Disposable[]) {
  const ext = vscode.extensions.getExtension<{ getAPI(v: 1): GitAPI }>('vscode.git');
  if (!ext) { return; }
  let api: GitAPI;
  try {
    api = (ext.isActive ? ext.exports : await ext.activate()).getAPI(1);
  } catch {
    return; // Git disabled or unavailable: just no Git reactions
  }

  // Each open repository's listeners, dropped when it's closed (or on deactivation).
  const watched = new Map<GitRepository, vscode.Disposable[]>();
  const unwatch = (repo: GitRepository) => {
    watched.get(repo)?.forEach((d) => d.dispose());
    watched.delete(repo);
  };
  const watch = (repo: GitRepository) => {
    unwatch(repo); // opened again: don't listen twice
    const listeners: vscode.Disposable[] = [];
    watched.set(repo, listeners);
    const snap = () => {
      const h = repo.state.HEAD;
      return {
        commit: h?.commit, branch: h?.name, ahead: h?.ahead ?? 0,
        upstream: !!h?.upstream, conflicts: repo.state.mergeChanges.length,
      };
    };
    let prev = snap();
    const hasCommitEvent = typeof repo.onDidCommit === 'function';
    if (repo.onDidCommit) {
      listeners.push(repo.onDidCommit(() => { if (enabled('reactToGit')) { notify('celebrate', 'commit!'); } }));
    }
    listeners.push(repo.state.onDidChange(() => {
      const cur = snap();
      if (enabled('reactToGit')) {
        if (cur.conflicts > 0 && prev.conflicts === 0) {
          notify('scared', 'conflict!');
        } else if (cur.branch && prev.branch && cur.branch !== prev.branch) {
          notify('jump', cur.branch.length > 14 ? cur.branch.slice(0, 13) + '…' : cur.branch);
        } else if (cur.commit === prev.commit && prev.ahead > 0 && cur.ahead === 0 && cur.upstream) {
          notify('celebrate', 'pushed!');
        } else if (!hasCommitEvent && cur.commit !== prev.commit && cur.ahead > prev.ahead) {
          notify('celebrate', 'commit!'); // older VS Code: infer the commit from HEAD
        }
      }
      prev = cur;
    }));
  };

  api.repositories.forEach(watch);
  subs.push(api.onDidOpenRepository(watch));
  if (api.onDidCloseRepository) { subs.push(api.onDidCloseRepository(unwatch)); }
  subs.push({ dispose: () => [...watched.keys()].forEach(unwatch) });
}

// --- Tasks and terminal commands ---------------------------------------------

// The bit of the terminal shell integration API (VS Code 1.93+) we use.
interface ShellIntegrationWindow {
  onDidEndTerminalShellExecution?: vscode.Event<{
    exitCode: number | undefined;
    execution: { commandLine: { value: string } };
  }>;
}

// Terminal commands worth a reaction: test runners and builds — judged by the
// program or its subcommand / script name, so `git commit -m "fix tests"` or
// `cd test` don't count. Script names may carry a suffix (`test:unit`, `build-prod`).
const TEST_NAME = /^(test|tests|spec|e2e|jest|vitest|mocha|ava|pytest|phpunit|pest|rspec|karma|playwright|cypress)([:\-_.].*)?$/;
const BUILD_NAME = /^(build|compile|tsc|webpack|rollup|esbuild|msbuild|package)([:\-_.].*)?$/;
// Programs whose first non-flag argument says what they do (`go test`, `npm run build`).
const RUNNERS = new Set(['npm', 'yarn', 'pnpm', 'bun', 'npx', 'pnpx', 'bunx', 'go', 'cargo', 'dotnet',
  'mvn', 'mvnw', 'gradle', 'gradlew', 'make', 'mix', 'swift', 'deno', 'vite', 'ng', 'nx', 'turbo']);

export function classifyCommand(cmd: string): string {
  const words = cmd.trim().split(/\s+/);
  let i = 0;
  while (i < words.length && /^\w+=/.test(words[i])) { i++; } // skip VAR=value prefixes
  let name = (words[i] || '').replace(/^.*[\\/]/, '').replace(/\.(exe|cmd|bat|sh)$/i, '').toLowerCase();
  const args = words.slice(i + 1).filter((w) => !w.startsWith('-'));
  if (RUNNERS.has(name)) {
    const runner = name;
    name = ((args[0] === 'run' || args[0] === 'run-script' ? args[1] : args[0]) || '').toLowerCase();
    if (runner === 'make' && !TEST_NAME.test(name)) { return 'build'; } // any make target builds
  } else if (/^py(thon)?3?$/.test(name) && words[i + 1] === '-m') {
    name = (words[i + 2] || '').toLowerCase(); // python -m pytest
  }
  return TEST_NAME.test(name) ? 'tests' : BUILD_NAME.test(name) ? 'build' : '';
}

// Exit codes of a run you stopped yourself (Ctrl+C on a watcher, a killed task):
// SIGINT / SIGTERM in POSIX shells (128 + n), STATUS_CONTROL_C_EXIT on Windows.
const INTERRUPTED = new Set([130, 143, 0xC000013A, 0xC000013A | 0]);
export const interrupted = (code: number) => INTERRUPTED.has(code);

function result(label: string, ok: boolean, notify: Notify) {
  notify(ok ? 'celebrate' : 'scared', `${label} ${ok ? '✓' : '✗'}`);
}

export function watchTasks(notify: Notify, subs: vscode.Disposable[]) {
  subs.push(vscode.tasks.onDidEndTaskProcess((e) => {
    if (e.exitCode === undefined || interrupted(e.exitCode) || !enabled('reactToTasks')) { return; }
    const task = e.execution.task;
    if (task.isBackground) { return; } // watchers: their exit is not a result
    const label = task.group === vscode.TaskGroup.Test ? 'tests'
      : task.group === vscode.TaskGroup.Build ? 'build'
      : task.name.length > 12 ? task.name.slice(0, 11) + '…' : task.name;
    result(label, e.exitCode === 0, notify);
  }));

  // Commands typed in the integrated terminal (needs shell integration, VS Code 1.93+;
  // typed here because @types/vscode is pinned to the oldest supported version).
  const win = vscode.window as unknown as ShellIntegrationWindow;
  if (typeof win.onDidEndTerminalShellExecution === 'function') {
    subs.push(win.onDidEndTerminalShellExecution((e) => {
      if (e.exitCode === undefined || interrupted(e.exitCode) || !enabled('reactToTasks')) { return; }
      const label = classifyCommand(e.execution.commandLine.value);
      if (label) { result(label, e.exitCode === 0, notify); }
    }));
  }
}
