'use strict';
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');

// The Gerrit configuration of this machine never decides a test.
process.env.GERRIT_URL = 'https://review.whamcloud.com';
delete process.env.GERRIT_CLI_ENV_FILE;

async function temporary(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lreview-test-'));
  // Again when something that is just ending still writes there.
  t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return directory;
}

async function repository(t) {
  const directory = await temporary(t);
  // Every commit a second after the one before, as on a real branch: git
  // orders commits of the same second as it was given them, and a fast
  // machine makes several commits within one second.
  let clock = 0;
  const env = args => {
    if (args[0] !== 'commit') return process.env;
    clock = Math.max(Math.floor(Date.now() / 1000), clock + 1);
    return { ...process.env, GIT_AUTHOR_DATE: `${clock} +0000`, GIT_COMMITTER_DATE: `${clock} +0000` };
  };
  const git = (...args) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', env: env(args) }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test Author');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', path.join(directory, 'no-hooks'));
  const commit = async (text, subject) => {
    await fs.writeFile(path.join(directory, 'file.c'), text);
    git('add', 'file.c'); git('commit', '-qm', subject);
    return git('rev-parse', 'HEAD');
  };
  return { directory, git, commit };
}

async function script(directory, name, source) {
  const file = path.join(directory, name);
  await fs.writeFile(file, `#!${process.execPath}\n${source}`, { mode: 0o700 });
  return file;
}

async function until(fn, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for test condition.');
}

// The whole extension over a repository, with its clock and long timers in the
// hands of the test. Programs it is not given count as not installed. The
// editor opens no documents unless the test passes a list for them, as shown.
// Questions go to answer(message, choices), which gives the choice taken.
async function extension(t, { directory, root, head, settings: chosen = {}, saved = new Map(), shown, storage = 'storage', answer = () => undefined }) {
  const now = Date.now, clock = { ahead: 0 };
  Date.now = () => now() + clock.ahead;
  t.after(() => { Date.now = now; });
  const timers = [], messages = [], errors = [], log = [], commands = new Map();
  const noop = () => {}, disposable = () => ({ dispose: noop }), uri = file => ({ fsPath: file, scheme: 'file', toString: () => file });
  const settings = { commitLimit: 30, mode: 'full', jobs: 1, timeout: 60,
    ...Object.fromEntries(['lreviewPath', 'codexPath', 'claudePath', 'auggiePath', 'gerritDashboardPath'].map(key => [key, path.join(directory, 'not-installed')])), ...chosen };
  let provider, receive;
  const vscode = {
    workspace: { isTrusted: true, workspaceFolders: [{ uri: uri(root) }], getConfiguration: () => ({ get: (key, fallback) => settings[key] ?? fallback, inspect: () => ({}), update: async () => {} }),
      ...(shown ? { openTextDocument: async target => ({ uri: target, lineCount: 1 }) } : {}),
      registerTextDocumentContentProvider: disposable, onDidCloseTextDocument: disposable, onDidChangeWorkspaceFolders: disposable, onDidChangeConfiguration: disposable },
    StatusBarAlignment: { Left: 1 }, CommentMode: { Preview: 1 }, CommentThreadCollapsibleState: { Expanded: 1 }, ConfigurationTarget: { Global: 1, Workspace: 2 },
    env: { language: 'en' },
    window: { createStatusBarItem: () => ({ show: noop, dispose: noop }), onDidChangeWindowState: disposable, onDidCloseTerminal: disposable,
      createOutputChannel: () => ({ appendLine: line => log.push(line), append: noop, clear: noop, show: noop, dispose: noop }),
      showTextDocument: async document => shown.push(document.uri.path),
      showWarningMessage: async (message, ...choices) => answer(message, choices.filter(choice => typeof choice === 'string')),
      showInformationMessage: async (message, ...choices) => answer(message, choices.filter(choice => typeof choice === 'string')),
      showErrorMessage: message => errors.push(message), registerWebviewViewProvider: (name, value) => { provider = value; return disposable(); } },
    commands: { registerCommand: (id, fn) => { commands.set(id, fn); return disposable(); }, executeCommand: async (id, ...args) => commands.get(id)?.(...args) },
    comments: { createCommentController: () => ({ createCommentThread: () => ({ dispose: noop }), dispose: noop }) },
    extensions: { getExtension: name => name === 'vscode.git' ? { activate: async () => ({ getAPI: () => ({ repositories: [{ rootUri: uri(root),
      state: { HEAD: { commit: head, name: 'work' }, onDidChange: disposable } }], onDidOpenRepository: disposable, onDidCloseRepository: disposable }) }) } : undefined },
    Position: class {}, Range: class {},
    Uri: { parse: value => value, file: uri, joinPath: (base, ...parts) => uri(path.join(base.fsPath, ...parts)), from: parts => ({ ...parts, toString: () => JSON.stringify(parts) }) },
  };
  const extensionPath = path.resolve(__dirname, '..'), file = path.join(extensionPath, 'src/extension.js'), nativeRequire = createRequire(file), module = { exports: {} };
  vm.runInNewContext(await fs.readFile(file, 'utf8'), { module, require: name => name === 'vscode' ? vscode : nativeRequire(name),
    process, setTimeout, clearTimeout, console, AbortController, Date,
    setInterval: (fn, ms) => timers.push({ fn, ms }), clearInterval: noop }, { filename: file });
  const context = { extensionPath, extensionUri: uri(extensionPath), subscriptions: [], storageUri: uri(path.join(directory, storage)),
    globalStorageUri: uri(path.join(directory, 'global')), workspaceState: { get: (key, fallback) => saved.has(key) ? saved.get(key) : fallback, update: async (key, value) => { saved.set(key, value); } } };
  // The files of the test go only after the extension has stopped.
  const stop = async () => { await module.exports.deactivate(); for (const entry of context.subscriptions) entry.dispose(); };
  const api = await module.exports.activate(context);
  provider.resolveWebviewView({ webview: { cspSource: 'x', asWebviewUri: String, postMessage: message => messages.push(message),
    onDidReceiveMessage: listener => { receive = listener; return disposable(); } } });
  await receive({ type: 'ready' });
  // The timer that checks the lists and the history, about once a minute.
  const minute = timers.filter(entry => entry.ms >= 60000).at(-1).fn;
  // The timer that picks up what other windows saved, every five seconds.
  const share = timers.find(entry => entry.ms === 5000).fn;
  return { api, minute, share, clock, log, errors, stop, receive, last: () => messages.at(-1) };
}

module.exports = { temporary, repository, script, until, extension };
