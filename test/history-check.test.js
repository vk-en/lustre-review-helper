'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createRequire } = require('node:module');
const { repository, script, until } = require('./helpers');

const PROJECT = 'fs/lustre-release', HOUR = 3600000;
const id = digit => `I${String(digit).repeat(40)}`;
const gerritDate = at => new Date(at).toISOString().replace('T', ' ').replace('Z', '000000');

// The whole extension over a saved history, with its timers and clock in the
// hands of the test. No review is opened, except where the test says so.
async function setup(t) {
  const repo = await repository(t), root = repo.git('rev-parse', '--show-toplevel');
  repo.git('remote', 'add', 'origin', `https://review.whamcloud.com/${PROJECT}`);
  const start = await repo.commit('start\n', 'LU-1 start');
  const commit = (parent, subject, digit, at = Date.now()) => {
    const file = path.join(repo.directory, 'message');
    require('node:fs').writeFileSync(file, `${subject}\n${digit ? `\nChange-Id: ${id(digit)}\n` : ''}`);
    return require('node:child_process').execFileSync('git', ['-C', repo.directory, 'commit-tree', `${parent}^{tree}`, '-p', parent, '-F', file],
      { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: `${Math.floor(at / 1000)} +0000`, GIT_COMMITTER_DATE: `${Math.floor(at / 1000)} +0000` } }).trim();
  };
  // The main branch moved on; the branch of a release stayed where the commits started.
  let main = start;
  for (let n = 0; n < 4; n++) main = commit(main, `LU-9 main ${n}`);
  repo.git('update-ref', 'refs/remotes/origin/b9_0', main);
  repo.git('update-ref', 'refs/remotes/origin/b9_0.rel1', commit(start, 'LU-9 release'));

  const stateFile = path.join(repo.directory, 'gerrit-state.json'), callFile = path.join(repo.directory, 'gerrit-calls');
  const gerritPath = await script(repo.directory, 'gerrit', `
    const fs=require('fs'),args=process.argv.slice(2),{offline,changes}=JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)},'utf8'));
    if(args[0]==='--version'){console.log('gerrit 0.2.45');process.exit(0);}
    if(args[0]==='check'){console.log(JSON.stringify({status:'connected',authenticated:true}));process.exit(0);}
    fs.appendFileSync(${JSON.stringify(callFile)},args.join(' ')+'\\n');
    if(offline){console.error('GERRIT_PASS=made-up');process.exit(1);}
    if(args[0]==='search') {
      const query=args.at(-1),found=changes.filter(c=>query.split(' OR ').includes('change:'+c.number)||query==='change:'+c.changeId+' project:'+${JSON.stringify(PROJECT)});
      console.log(JSON.stringify({changes:found.map(c=>({number:c.number,project:${JSON.stringify(PROJECT)},branch:c.branch,status:c.status,updated:c.closed,...(c.status==='MERGED'?{submitted:c.closed}:{})}))}));process.exit(0);
    }
    const c=args[0]==='info'&&changes.find(c=>args[1]==='https://review.whamcloud.com/'+c.number);
    if(!c)process.exit(4);
    console.log(JSON.stringify({change_number:c.number,change_id:c.changeId,project:${JSON.stringify(PROJECT)},branch:c.branch,status:c.status,current_patchset:1,current_revision:'e'.repeat(40)}));
  `);
  const gerrit = async state => fs.writeFile(stateFile, JSON.stringify(state));
  const calls = async () => (await fs.readFile(callFile, 'utf8').catch(() => '')).split('\n').filter(Boolean);

  const runs = path.join(repo.directory, 'storage', 'runs'), names = new Map();
  const review = async (name, { sha, number }) => {
    const run = crypto.randomUUID(), key = number ? `gerrit:${number}:1` : sha, directory = path.join(runs, run);
    names.set(run, name);
    await fs.mkdir(path.join(directory, 'artifacts'), { recursive: true });
    await fs.writeFile(path.join(directory, 'run.json'), JSON.stringify({ id: run, repo: root, directory, agent: 'codex', status: 'completed', mode: 'full',
      repository: crypto.createHash('sha256').update(root).digest('hex').slice(0, 16), startedAt: '2026-12-01T10:00:00.000Z', finishedAt: '2026-12-01T10:05:00.000Z',
      commits: [key], subjects: [{ sha: key, subject: name }], log: '',
      ...(number ? { gerritPatches: [{ id: key, number, patchset: 1, project: PROJECT, branch: 'b9_0', revision: 'e'.repeat(40), subject: name,
        url: `https://review.whamcloud.com/c/${PROJECT}/+/${number}/1` }] } : {}),
      results: [{ sha: sha || 'e'.repeat(40), ...(number ? { target: key } : {}), status: 'clean', comments: [] }] }));
    return run;
  };
  const kept = async () => (await fs.readdir(runs)).map(run => names.get(run)).sort();

  const activate = async () => {
    const now = Date.now, clock = { ahead: 0 };
    Date.now = () => now() + clock.ahead;
    t.after(() => { Date.now = now; });
    const timers = [], messages = [], errors = [], log = [];
    const noop = () => {}, disposable = () => ({ dispose: noop }), uri = file => ({ fsPath: file, scheme: 'file', toString: () => file });
    const settings = { commitLimit: 30, mode: 'full', jobs: 1, timeout: 60, gerritPath,
      ...Object.fromEntries(['lreviewPath', 'codexPath', 'claudePath', 'auggiePath', 'gerritDashboardPath'].map(key => [key, path.join(repo.directory, 'not-installed')])) };
    let provider, receive;
    const vscode = {
      workspace: { isTrusted: true, workspaceFolders: [{ uri: uri(root) }], getConfiguration: () => ({ get: (key, fallback) => settings[key] ?? fallback, inspect: () => ({}), update: async () => {} }),
        registerTextDocumentContentProvider: disposable, onDidCloseTextDocument: disposable, onDidChangeWorkspaceFolders: disposable, onDidChangeConfiguration: disposable },
      StatusBarAlignment: { Left: 1 }, CommentMode: { Preview: 1 }, CommentThreadCollapsibleState: { Expanded: 1 }, ConfigurationTarget: { Global: 1, Workspace: 2 },
      env: { language: 'en' },
      window: { createStatusBarItem: () => ({ show: noop, dispose: noop }), onDidChangeWindowState: disposable, onDidCloseTerminal: disposable,
        createOutputChannel: () => ({ appendLine: line => log.push(line), append: noop, clear: noop, show: noop, dispose: noop }),
        showErrorMessage: message => errors.push(message), registerWebviewViewProvider: (name, value) => { provider = value; return disposable(); } },
      commands: { registerCommand: disposable, executeCommand: async () => {} },
      comments: { createCommentController: () => ({ createCommentThread: () => ({ dispose: noop }), dispose: noop }) },
      extensions: { getExtension: name => name === 'vscode.git' ? { activate: async () => ({ getAPI: () => ({ repositories: [{ rootUri: uri(root),
        state: { HEAD: { commit: start, name: 'work' }, onDidChange: disposable } }], onDidOpenRepository: disposable, onDidCloseRepository: disposable }) }) } : undefined },
      Uri: { parse: value => value, file: uri, joinPath: (base, ...parts) => uri(path.join(base.fsPath, ...parts)), from: parts => ({ ...parts }) },
    };
    const extensionPath = path.resolve(__dirname, '..'), file = path.join(extensionPath, 'src/extension.js'), nativeRequire = createRequire(file), module = { exports: {} };
    vm.runInNewContext(await fs.readFile(file, 'utf8'), { module, require: name => name === 'vscode' ? vscode : nativeRequire(name),
      process, setTimeout, clearTimeout, console, AbortController, Date,
      setInterval: (fn, ms) => timers.push({ fn, ms }), clearInterval: noop }, { filename: file });
    const context = { extensionPath, extensionUri: uri(extensionPath), subscriptions: [], storageUri: uri(path.join(repo.directory, 'storage')),
      globalStorageUri: uri(path.join(repo.directory, 'global')), workspaceState: { get: (key, fallback) => fallback, update: async () => {} } };
    // The files of the test go only after the extension has stopped.
    const stop = async () => { await module.exports.deactivate(); for (const entry of context.subscriptions) entry.dispose(); };
    await module.exports.activate(context);
    provider.resolveWebviewView({ webview: { cspSource: 'x', asWebviewUri: String, postMessage: message => messages.push(message),
      onDidReceiveMessage: listener => { receive = listener; return disposable(); } } });
    await receive({ type: 'ready' });
    // The timer that checks the lists and the history, about once a minute.
    const minute = timers.filter(entry => entry.ms >= 60000).at(-1).fn;
    return { minute, clock, log, errors, stop, receive, last: () => messages.at(-1) };
  };
  return { start, commit, gerrit, calls, review, kept, activate };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 400));

test('reviews of commits that landed go by themselves, without opening them', async t => {
  const { start, commit, gerrit, calls, review, kept, activate } = await setup(t), now = Date.now(), day = 24 * HOUR;
  // None of these commits is on the current branch, so Local commits shows none.
  await review('landed', { sha: commit(start, 'LU-2 landed', 2, now - 9 * day) });
  await review('port', { sha: commit(start, 'LU-3 port to the release', 3, now - day) });
  await review('elsewhere', { sha: commit(start, 'LU-4 landed on master only', 4, now - 9 * day) });
  await review('open', { sha: commit(start, 'LU-5 open', 5, now - 9 * day) });
  const change = (number, digit, status, closed, branch = 'b9_0') => ({ number, changeId: id(digit), branch, status, closed: gerritDate(closed) });
  const changes = [change(102, 2, 'MERGED', now - 5 * day), change(103, 3, 'MERGED', now - 5 * day), change(104, 4, 'MERGED', now - 5 * day, 'master'), change(105, 5, 'NEW', now)];
  await gerrit({ changes });
  const { minute, clock, log, errors, stop } = await activate();
  assert.deepEqual(await kept(), ['elsewhere', 'landed', 'open', 'port']);
  assert.deepEqual(await calls(), [], 'opening a window asks nothing by itself');

  minute(); await until(async () => !(await kept()).includes('landed'));
  await settle();
  assert.deepEqual(await kept(), ['elsewhere', 'open', 'port'], 'it landed on the main branch, although the release branch is closer');
  assert.equal(log.filter(line => line.includes('deleted the review')).length, 1);

  // It lands: noticed within the hour, not asked about every minute.
  const asked = (await calls()).length;
  changes[3] = change(105, 5, 'MERGED', now); await gerrit({ changes });
  minute(); await settle();
  assert.equal((await calls()).length, asked);
  clock.ahead = HOUR + 1000;
  minute(); await until(async () => !(await kept()).includes('open'));
  await settle();
  assert.deepEqual(await kept(), ['elsewhere', 'port'], 'a commit newer than the landing, and one that landed on another branch, are other work');
  assert.deepEqual(errors, []);
  await stop();
});

test('a Gerrit check that fails is repeated soon, and the newest answer counts', async t => {
  const { gerrit, calls, review, kept, activate } = await setup(t);
  const first = await review('first', { number: 201 }), change = (number, status) => ({ number, changeId: id(number % 10), branch: 'b9_0', status, closed: gerritDate(Date.now()) });
  await review('second', { number: 202 });
  await gerrit({ offline: true, changes: [] });
  const { minute, clock, log, errors, stop, receive, last } = await activate();
  const searches = async () => (await calls()).filter(line => line.startsWith('search')).length;
  minute(); await until(async () => await searches() === 1); await settle();
  minute(); await settle();
  assert.equal(await searches(), 1, 'not every minute');
  clock.ahead = 301000;
  minute(); await until(async () => await searches() === 2); await settle();
  assert.equal(log.filter(line => line.startsWith('Gerrit status of reviewed changes')).length, 1, 'said once');
  assert.ok(!log.join('\n').includes('GERRIT_PASS'));
  assert.deepEqual(await kept(), ['first', 'second'], 'no answer is no reason to delete');

  // Back online five minutes later instead of after an hour.
  await gerrit({ changes: [change(201, 'NEW'), change(202, 'ABANDONED')] });
  clock.ahead = 602000;
  minute(); await until(async () => !(await kept()).includes('second')); await settle();
  assert.deepEqual(await kept(), ['first']);

  // Opening the review shows that it landed since. The clean-up believes that too.
  await gerrit({ changes: [change(201, 'MERGED')] });
  const before = await searches();
  await receive({ type: 'section', value: 'history' });
  const report = await until(() => last().gerritHistory?.find(entry => entry.id.startsWith(first)));
  await receive({ type: 'gerritHistory', id: report.id });
  await until(() => last().gerritRun?.gerritState?.status === 'MERGED');
  minute(); await until(async () => !(await kept()).length);
  assert.equal(await searches(), before, 'no search was needed');
  assert.deepEqual(errors, []);
  await stop();
});
