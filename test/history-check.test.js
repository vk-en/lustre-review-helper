'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { repository, script, until, extension } = require('./helpers');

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
    const fs=require('fs'),args=process.argv.slice(2),{offline,changes,conflicts}=JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)},'utf8'));
    if(args[0]==='--version'){console.log('gerrit 0.2.45');process.exit(0);}
    if(args[0]==='check'){console.log(JSON.stringify({status:'connected',authenticated:true}));process.exit(0);}
    fs.appendFileSync(${JSON.stringify(callFile)},args.join(' ')+'\\n');
    if(offline){console.error('GERRIT_PASS=made-up');process.exit(1);}
    if(args[0]==='search') {
      const query=args.at(-1),found=changes.filter(c=>query.split(' OR ').includes('change:'+c.number)||query==='change:'+c.changeId+' project:'+${JSON.stringify(PROJECT)});
      console.log(JSON.stringify({changes:found.map(c=>({number:c.number,project:${JSON.stringify(PROJECT)},branch:c.branch,status:c.status,updated:c.closed,...(c.status==='MERGED'?{submitted:c.closed}:{})}))}));process.exit(0);
    }
    if(args[0]==='conflicts'){console.log(JSON.stringify(conflicts));process.exit(0);}
    const c=args[0]==='info'&&changes.find(c=>args[1]==='https://review.whamcloud.com/'+c.number);
    if(!c)process.exit(4);
    console.log(JSON.stringify({change_number:c.number,change_id:c.changeId,project:${JSON.stringify(PROJECT)},branch:c.branch,status:c.status,current_patchset:1,current_revision:c.revision||'e'.repeat(40),...c.info}));
  `);
  const gerrit = async state => fs.writeFile(stateFile, JSON.stringify(state));
  const calls = async () => (await fs.readFile(callFile, 'utf8').catch(() => '')).split('\n').filter(Boolean);

  const runs = path.join(repo.directory, 'storage', 'runs'), names = new Map();
  const review = async (name, { sha, number, landsOn }) => {
    const run = crypto.randomUUID(), key = number ? `gerrit:${number}:1` : sha, directory = path.join(runs, run);
    names.set(run, name);
    await fs.mkdir(path.join(directory, 'artifacts'), { recursive: true });
    await fs.writeFile(path.join(directory, 'run.json'), JSON.stringify({ id: run, repo: root, directory, agent: 'codex', status: 'completed', mode: 'full',
      repository: crypto.createHash('sha256').update(root).digest('hex').slice(0, 16), startedAt: '2026-12-01T10:00:00.000Z', finishedAt: '2026-12-01T10:05:00.000Z',
      commits: [key], subjects: [{ sha: key, subject: name }], log: '', ...(landsOn ? { landsOn: { [sha]: { project: PROJECT, branch: landsOn } } } : {}),
      ...(number ? { gerritPatches: [{ id: key, number, patchset: 1, project: PROJECT, branch: 'b9_0', revision: 'e'.repeat(40), subject: name,
        url: `https://review.whamcloud.com/c/${PROJECT}/+/${number}/1` }] } : {}),
      results: [{ sha: sha || 'e'.repeat(40), ...(number ? { target: key } : {}), status: 'clean', comments: [] }] }));
    return run;
  };
  const kept = async () => (await fs.readdir(runs)).map(run => names.get(run)).sort();

  const activate = shown => extension(t, { directory: repo.directory, root, head: start, settings: { gerritPath }, shown });
  return { directory: repo.directory, git: repo.git, start, commit, gerrit, calls, review, kept, activate };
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

test('the conflicts of a local commit are checked while Gerrit holds this very commit', async t => {
  const { start, commit, gerrit, calls, review, activate } = await setup(t);
  const same = commit(start, 'LU-6 pushed', 6), amended = commit(start, 'LU-7 amended', 7), closed = commit(start, 'LU-8 abandoned', 8);
  const runs = {};
  for (const [name, sha] of Object.entries({ same, amended, closed })) runs[name] = await review(name, { sha });
  const change = (number, digit, status, revision) => ({ number, changeId: id(digit), branch: 'b9_0', status, revision, closed: gerritDate(Date.now()) });
  const other = { cn: 300, ps: 1, commit: 'c'.repeat(40), subject: 'Other change', files: ['file.c'], landing: { target_first: 'conflict', candidate_first: 'conflict' },
    hunks: { landing: { 'file.c': [{ line: 1, kind: 'edit-edit', order: 'candidate_first', text: '<<<<<<<' }] } } };
  const conflicts = { change: 106, project: PROJECT, branch: 'b9_0', patchset: 1, commit: same, tip: 'b'.repeat(40), status: 'ok',
    counts: { tried: 1, candidates: 2 }, conflicts: [other], watch: [], silent_only: [], errors: [] };
  const changes = [change(106, 6, 'NEW', same), change(107, 7, 'NEW', 'd'.repeat(40)), change(108, 8, 'ABANDONED', closed)];
  await gerrit({ changes, conflicts });
  const shown = [], { errors, stop, receive, last } = await activate(shown);
  const checks = async () => (await calls()).filter(line => line.startsWith('conflicts'));
  await receive({ type: 'section', value: 'history' });
  const open = async (name, state) => {
    const { id: report } = await until(() => last().history?.find(entry => entry.id.startsWith(runs[name])));
    await receive({ type: 'history', id: report });
    await until(() => last().run?.gerritState?.link?.state === state);
    return report;
  };

  for (const [name, state] of [['amended', 'outdated'], ['closed', 'abandoned']]) {
    await receive({ type: 'checkConflicts', id: await open(name, state) });
    assert.equal(last().run.conflictScan, undefined, state);
  }
  assert.deepEqual(await checks(), [], 'another version of a commit has other conflicts');

  const report = await open('same', 'current');
  assert.deepEqual(await checks(), [], 'only on request');
  await receive({ type: 'checkConflicts', id: report });
  assert.match((await checks()).join('\n'), /^conflicts https:\/\/review\.whamcloud\.com\/106 --repo \S+ --full --all$/);
  const { data, error } = last().run.conflictScan;
  assert.deepEqual([error, data.number, data.ps, data.rows.map(row => row.number)], [undefined, 106, 1, [300]]);
  await receive({ type: 'checkConflicts', id: report, other: 300 });
  assert.match(shown.at(-1), /Gerrit-106-PS1-300-PS1\.diff$/);

  // A new patchset, which the link does not know yet.
  await gerrit({ changes, conflicts: { ...conflicts, patchset: 2, commit: 'd'.repeat(40) } });
  await receive({ type: 'checkConflicts', id: report });
  assert.equal(last().run.conflictScan.data, undefined);
  assert.match(last().run.conflictScan.error, /another version of this commit: PS 2/);
  assert.deepEqual(errors, []);
  await stop();
});

test('a cached abandonment cannot delete a local report before Gerrit confirms it', async t => {
  const { directory, start, commit, review, gerrit, calls, kept, activate } = await setup(t);
  const sha = commit(start, 'LU-8 restored', 8);
  await review('restored', { sha });
  const global = path.join(directory, 'global');
  await fs.mkdir(global, { recursive: true });
  const change = { number: 811, changeId: id(8), branch: 'b9_0', revision: sha, status: 'ABANDONED', ps: 1 };
  const entry = { format: 4, checkedAt: Date.now() - 24 * HOUR, changes: [change] };
  await fs.writeFile(path.join(global, 'gerrit-links.json'), JSON.stringify({ version: 1, changes: {
    [PROJECT + '\n' + change.changeId]: entry,
  } }));
  await gerrit({ offline: true, changes: [] });
  const { minute, clock, stop } = await activate();
  try {
    assert.deepEqual(await kept(), ['restored']);
    assert.deepEqual(await calls(), []);
    minute();
    await until(async () => (await calls()).length);
    await settle();
    assert.deepEqual(await kept(), ['restored'], 'an offline check must keep the report');
    const before = (await calls()).length;
    minute(); await settle();
    assert.equal((await calls()).length, before, 'a stale disk entry cannot bypass the retry delay');
    await gerrit({ changes: [{ ...change, status: 'NEW' }] });
    clock.ahead = 301000;
    minute();
    await until(async () => (await calls()).some(line => line.startsWith('info ')));
    await settle();
    assert.deepEqual(await kept(), ['restored']);
    await gerrit({ changes: [change] });
    clock.ahead += HOUR + 1000;
    minute();
    await until(async () => !(await kept()).length);
  } finally { await stop(); }
});

test('the card of a review shows the newest tests and votes of a patchset, whichever read them', async t => {
  const { directory, gerrit, calls, review, activate } = await setup(t), run = await review('first', { number: 201 }), old = Date.now() - 24 * HOUR;
  const queued = { number: 201, ps: 6, kind: 'author', reviewed: true, ci: 'failed', build: 'passed', tests: 'failed', failedTests: ['sanity'], votes: [{ name: 'Reviewer', value: -1 }], voteThreshold: 2 };
  const list = (item, at) => fs.writeFile(path.join(directory, 'global', 'gerrit-reviews.json'),
    JSON.stringify({ version: 1, projects: { [PROJECT]: { refreshedAt: new Date(at + 60000).toISOString(), readAt: new Date(at).toISOString(), account: 'Me', waiting: [], progress: [item] } } }));
  await fs.mkdir(path.join(directory, 'global'));
  await list(queued, old);
  const info = (ps, vote, value) => ({ number: 201, changeId: id(1), branch: 'b9_0', status: 'NEW', info: { current_patchset: ps, jenkins_build: { status: 'SUCCESS' }, ci: { maloo_vote: vote },
    reviewers: [{ name: 'Reviewer', approvals: { 'Code-Review': value } }] } });
  await gerrit({ changes: [info(6, 1, '+1')] });
  const { clock, share, errors, stop, receive, last } = await activate();
  try {
    const card = () => { const { current, tests, failedTests, votes, voteThreshold } = last().gerritRun?.gerritState || {}; return [current, tests, failedTests, votes?.map(vote => vote.value), voteThreshold]; };
    const report = await until(() => last().gerritHistory?.find(entry => entry.runId === run));
    await receive({ type: 'section', value: 'history' });
    await receive({ type: 'gerritHistory', id: report.id });
    await until(() => last().gerritRun?.gerritState?.status);
    assert.deepEqual(card(), [6, 'passed', undefined, [1], 2]);

    // The list was read later in another window.
    await list({ ...queued, votes: [] }, Date.now() + 1000);
    share(); await until(() => card()[1] === 'failed');
    assert.deepEqual(card(), [6, 'failed', ['sanity'], [], 2]);

    // An answer about an older patchset changes nothing, although it came last.
    const asked = (await calls()).length;
    await gerrit({ changes: [info(5, 1, '+1')] });
    clock.ahead = 61000;
    await receive({ type: 'section', value: 'commits' }); await receive({ type: 'section', value: 'history' });
    await until(async () => (await calls()).length > asked); await settle();
    assert.deepEqual(card(), [6, 'failed', ['sanity'], [], 2]);
    assert.deepEqual(errors, []);
  } finally { await stop(); }
});

test('the report of an open backport stays when the original lands on a closer branch', async t => {
  const { directory, git, start, commit, gerrit, review, kept, activate } = await setup(t), now = Date.now(), day = 24 * HOUR;
  const remote = (name, sha) => git('update-ref', `refs/remotes/origin/${name}`, sha);
  remote('main', commit(start, 'LU-2 fix', 2));
  remote('stable', commit(commit(start, 'LU-9 stable'), 'LU-9 stable again'));
  const saved = commit(start, 'LU-2 fix, backport', 2, now - 9 * day), old = commit(start, 'LU-2 fix, first backport', 2, now - 8 * day);
  await review('saved', { sha: saved, landsOn: 'stable' });
  const run = await review('old', { sha: old });
  await fs.mkdir(path.join(directory, 'storage', 'runs', run, 'artifacts', 'markdown'));
  await fs.writeFile(path.join(directory, 'storage', 'runs', run, 'artifacts', 'markdown', 'old.md'), '# Review');
  await fs.writeFile(path.join(directory, 'storage', 'runs', run, 'artifacts', 'summary.json'),
    JSON.stringify({ old: { local: true, sha: old, status: 'clean', markdown: 'markdown/old.md' } }));
  // Gerrit knows only the original, which landed after both were made.
  await gerrit({ changes: [{ number: 302, changeId: id(2), branch: 'main', status: 'MERGED', closed: gerritDate(now - day) }] });
  const { minute, clock, errors, stop, receive, last } = await activate([]);
  try {
    await until(() => last().history?.length === 2);
    minute(); await settle();
    assert.deepEqual(await kept(), ['old', 'saved']);
    const { id: report } = last().history.find(entry => entry.id.startsWith(run));
    await receive({ type: 'section', value: 'history' });
    await receive({ type: 'history', id: report });
    await until(() => last().run?.hasReport);
    await receive({ type: 'reports' });
    assert.deepEqual(errors, [], 'it opens');

    // The backport lands: the saved branch is enough, the old review still names none.
    remote('stable', commit(git('rev-parse', 'refs/remotes/origin/stable'), 'LU-2 fix, landed', 2));
    clock.ahead = 601000;
    minute(); await until(async () => !(await kept()).includes('saved'));
    await settle();
    assert.deepEqual(await kept(), ['old'], 'nothing says which branch it was made for');
  } finally { await stop(); }
});
