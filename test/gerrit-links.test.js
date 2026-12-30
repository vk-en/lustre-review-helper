'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { temporary, script } = require('./helpers');
const { GerritLinks, findChanges, ownChange, entryFrom, changeDetails, branchConflict, landedSince, readPatchsetFiles, searchChanges, FRESH } = require('../src/gerrit-links');

const PROJECT = 'ex/lustre-release';
const id = digit => `I${digit.repeat(40)}`;
const sha = digit => digit.repeat(40);

test('a local commit links to its change: same commit, another version, merged, abandoned or none', async t => {
  const root = await temporary(t);
  const file = path.join(root, 'global', 'gerrit-links.json');
  let clock = 1_000_000;
  const calls = [];
  const change = (number, digit, extra) => ({ change_number: number, change_id: id(digit), project: PROJECT, branch: 'b_es6_0', status: 'NEW', ...extra });
  const changes = [
    change(101, '1', { current_patchset: 3, current_revision: sha('a'), mergeable: false }),
    change(102, '2', { current_patchset: 5, current_revision: sha('f') }),
    change(103, '3', { status: 'MERGED', current_patchset: 2, current_revision: sha('e'), mergeable: false }),
    change(104, '4', { status: 'ABANDONED', current_patchset: 1 }),
    change(106, '6', { branch: 'b_es7_0' }),
  ];
  let offline = false;
  const search = async (binary, project, changeId) => {
    calls.push(`search ${changeId[1]}`);
    if (offline) throw new Error('Could not search Gerrit.');
    return changes.filter(entry => entry.project === project && entry.change_id === changeId).map(entry => ({ number: entry.change_number, status: entry.status }));
  };
  const read = async (binary, url) => {
    const number = Number(url.split('/').at(-1));
    calls.push(`info ${number}`);
    return changes.find(entry => entry.change_number === number);
  };
  const options = { file, findGerrit: async () => '/bin/gerrit', search, read, now: () => clock };
  const links = new GerritLinks(options);
  const branches = ['b_es6_0'];
  const commits = [
    { sha: sha('a'), changeId: id('1'), branches }, { sha: sha('b'), changeId: id('2'), branches }, { sha: sha('c'), changeId: id('3'), branches },
    { sha: sha('d'), changeId: id('4'), branches }, { sha: sha('5'), changeId: id('5'), branches }, { sha: sha('6'), changeId: id('6'), branches }, { sha: sha('7') },
  ];
  assert.deepEqual(links.view(undefined, commits[0]), { state: 'none', reason: 'project' });
  assert.deepEqual(links.view(PROJECT, commits[6]), { state: 'none', reason: 'changeId' });
  assert.deepEqual(links.view(PROJECT, commits[0]), { state: 'unknown' });
  const pending = links.check(PROJECT, commits, root);
  assert.equal(links.view(PROJECT, commits[0]).state, 'checking');
  await pending;
  assert.deepEqual(commits.map(commit => links.view(PROJECT, commit).state), ['current', 'outdated', 'merged', 'abandoned', 'none', 'none', 'none']);
  assert.deepEqual(links.view(PROJECT, commits[1]), { state: 'outdated', number: 102, ps: 5, revision: sha('f'), branch: 'b_es6_0' });
  assert.equal(links.view(PROJECT, commits[5]).reason, 'missing', 'the change is on another branch: this port is not on Gerrit yet');
  assert.equal(links.view(PROJECT, { ...commits[5], branches: undefined }).number, 106, 'while the branch is not known, the only change is taken');
  assert.deepEqual(links.view(PROJECT, commits[0]), { state: 'current', number: 101, ps: 3, revision: sha('a'), branch: 'b_es6_0', conflict: true },
    'the same commit as on Gerrit, which Gerrit cannot merge');
  assert.equal(links.view(PROJECT, commits[2]).conflict, undefined, 'a merged change has no conflict');
  assert.equal(calls.length, 11, 'one search for each Change-Id and one read for each change');

  // Shared with other windows; merged changes are never read again, the rest after a while.
  const other = new GerritLinks(options);
  await other.load();
  assert.equal(other.view(PROJECT, commits[2]).number, 103);
  calls.length = 0;
  await links.check(PROJECT, commits, root);
  assert.equal(calls.length, 0, 'fresh results are not read again');
  clock += FRESH;
  await links.check(PROJECT, commits, root);
  assert.deepEqual(calls.sort(), ['info 101', 'info 102', 'info 106', 'search 1', 'search 2', 'search 4', 'search 5', 'search 6'],
    'a merged change is final, and an abandoned one is only searched for');
  clock += FRESH;
  offline = true;
  await links.check(PROJECT, commits, root);
  assert.equal(links.view(PROJECT, commits[0]).state, 'current', 'a failed lookup keeps the last known state');
  const unseen = { sha: sha('8'), changeId: id('8'), branches };
  await links.check(PROJECT, [unseen], root);
  assert.equal(links.view(PROJECT, unseen).state, 'unknown', 'a commit never found yet is unknown while Gerrit cannot be read');
  await other.reload();
  assert.equal(other.view(PROJECT, unseen).state, 'unknown', 'a failed lookup is not saved');
  offline = false; clock += FRESH;
  await links.check(PROJECT, [unseen], root);
  assert.equal(links.view(PROJECT, unseen).reason, 'missing', 'it is retried later');

  // An older version took a Change-Id on several branches for a missing change.
  const older = JSON.parse(await fs.readFile(file, 'utf8'));
  older.changes[`${PROJECT}\n${id('1')}`] = { missing: true, checkedAt: clock, format: 3 };
  // A tampered file is checked on load.
  const valid = { changes: [{ number: 1, status: 'NEW' }], checkedAt: 1, format: 4 };
  older.changes[`../x\n${id('1')}`] = valid;
  older.changes[`${PROJECT}\nnot-an-id`] = valid;
  older.changes[`${PROJECT}\n${id('9')}`] = { ...valid, changes: [{ number: -1, status: 'NEW' }] };
  await fs.writeFile(file, JSON.stringify(older));
  const upgraded = new GerritLinks(options);
  await upgraded.load();
  assert.deepEqual([...upgraded.entries.keys()].map(key => key.split('\n')[1][1]).sort(), ['2', '3', '4', '5', '6', '8']);
  assert.equal(upgraded.view(PROJECT, commits[0]).state, 'unknown');
  await upgraded.check(PROJECT, commits.slice(0, 1), root);
  assert.equal(upgraded.view(PROJECT, commits[0]).state, 'current', 'what an older version saved is looked up again at once');
  assert.equal(entryFrom({ change_number: 5, change_id: id('1'), project: 'other' }, id('1'), PROJECT), undefined);
});

test('a backport finds its own change although the original and other branches share its Change-Id', async t => {
  const root = await temporary(t), change = id('1');
  // As gerrit-cli 0.7.5 answers: `info` refuses the Change-Id, also with its project and branch.
  const binary = await script(root, 'gerrit', `
    const fs=require('fs'),path=require('path'),args=process.argv.slice(2);
    if(process.env.GERRIT_URL!=='https://review.whamcloud.com')process.exit(9);
    fs.appendFileSync(path.join(__dirname,'calls'),args.join(' ')+'\\n');
    const changes=[[68687,'fs/lustre-release','master','NEW','a',6],[68905,'ex/lustre-release','b_es6_0','NEW','b',2],[68906,'ex/lustre-release','b_es7_0','MERGED','c',4],[68907,'ex/lustre-release','b_es7_0-beta','NEW','d',1]]
      .map(([number,project,branch,status,digit,ps])=>({number,project,branch,status,digit,ps}));
    if(args[0]==='info'&&args[1].includes('${change}')){console.log(JSON.stringify({code:'INVALID_INPUT',message:'Change-Id matches 4 changes. Pass the change number.'}));process.exit(4);}
    if(args[0]==='info'){const c=changes.find(c=>args[1]==='https://review.whamcloud.com/'+c.number);
      console.log(JSON.stringify({change_number:c.number,change_id:'${change}',project:c.project,branch:c.branch,status:c.status,current_patchset:c.ps,current_revision:c.digit.repeat(40)}));process.exit(0);}
    if(args[0]!=='search'||args[1]!=='--limit')process.exit(9);
    const [,wanted,project]=/^change:(\\S+) project:(\\S+)$/.exec(args[3]);
    console.log(JSON.stringify({changes:wanted==='${change}'?changes.filter(c=>c.project===project).map(({number,project,branch,status})=>({number,project,branch,status})):[]}));
  `);
  const links = new GerritLinks({ file: path.join(root, 'links.json'), findGerrit: async () => binary });
  const commit = (digit, ...branches) => ({ sha: sha(digit), changeId: change, branches });
  await links.check(PROJECT, [commit('b', 'b_es6_0')], root);
  assert.deepEqual(links.view(PROJECT, commit('b', 'b_es6_0')), { state: 'current', number: 68905, ps: 2, revision: sha('b'), branch: 'b_es6_0' });
  const view = (...args) => { const { state, number } = links.view(PROJECT, commit(...args)); return [state, number]; };
  assert.deepEqual(view('9', 'b_es6_0', 'b_es6_0.ddn267.1'), ['outdated', 68905], 'amended locally');
  assert.deepEqual(view('9', 'b_es7_0', 'b_es7_0-next'), ['merged', 68906], 'the port to another branch has its own change');
  assert.deepEqual(view('9', 'b_es7_0-beta', 'b_es7_0'), ['outdated', 68907], 'of two possible branches, the one with an open change');
  assert.deepEqual(view('c', 'b_es7_0-beta', 'b_es7_0'), ['merged', 68906], 'the very same commit decides');
  assert.deepEqual(view('9', 'b_es5_2'), ['none', undefined], 'not uploaded for this branch');
  assert.deepEqual(view('b'), ['current', 68905], 'the same commit needs no branch');
  assert.deepEqual(view('9'), ['unknown', undefined], 'several changes and no branch: unknown, not missing');
  const calls = (await fs.readFile(path.join(root, 'calls'), 'utf8')).trim().split('\n');
  assert.deepEqual(calls, [`search --limit 20 change:${change} project:${PROJECT}`, ...[68905, 68906, 68907].map(number => `info https://review.whamcloud.com/${number}`)]);

  const refused = await script(root, 'refused', "console.log('GERRIT_PASS=secret');process.exit(4);");
  const failing = new GerritLinks({ file: path.join(root, 'other.json'), findGerrit: async () => refused });
  await failing.check(PROJECT, [commit('b', 'b_es6_0')], root);
  assert.equal(failing.view(PROJECT, commit('b', 'b_es6_0')).state, 'unknown', 'an error is not taken for a missing change');
  await assert.rejects(findChanges(refused, PROJECT, change, root), error => !error.message.includes('secret'));
});

test('a reviewed commit is closed with the change on a branch it can be meant for', async t => {
  const root = await temporary(t), closedAt = Date.parse('2026-01-02T03:04:05Z'), before = closedAt - 1, after = closedAt + 1;
  const cli = await script(root, 'gerrit', `
    if(process.argv[2]==='search')console.log(JSON.stringify({changes:[
      {number:1,project:'${PROJECT}',status:'MERGED',submitted:'2026-01-02 03:04:05.000000000',updated:'2026-01-03 01:00:00.000000000'},
      {number:2,project:'${PROJECT}',status:'ABANDONED',updated:'2026-01-02 03:04:05.000000000'},{number:3,project:'${PROJECT}',status:'NEW',updated:'2026-01-02 03:04:05.000000000'}]}));`);
  assert.deepEqual(await findChanges(cli, PROJECT, id('1'), root), [{ number: 1, status: 'MERGED', closedAt }, { number: 2, status: 'ABANDONED', closedAt }, { number: 3, status: 'NEW' }]);

  const file = path.join(root, 'links.json');
  let status = 'MERGED';
  const options = { file, findGerrit: async () => cli, search: async () => [{ number: 7, status, ...(status === 'NEW' ? {} : { closedAt }) }],
    read: async () => ({ change_number: 7, change_id: id('1'), project: PROJECT, branch: 'b_es6_0', status, current_revision: sha('f') }) };
  const links = new GerritLinks(options), commit = { sha: sha('a'), changeId: id('1'), branches: ['b_es6_0', 'b_es6_0.rel1'], committedAt: before };
  assert.equal(links.closed(PROJECT, commit), undefined, 'not known yet');
  await links.check(PROJECT, [commit], root);
  const closed = extra => links.closed(PROJECT, { ...commit, ...extra });
  assert.equal(closed(), 'merged', 'the closest branch is that of a release; the change landed on the main one');
  assert.equal(closed({ committedAt: after }), undefined, 'made after the landing: a port to the other branch');
  assert.equal(closed({ committedAt: undefined }), undefined);
  assert.equal(closed({ committedAt: after, branches: ['b_es6_0'] }), 'merged', 'it can be meant for nothing else');
  assert.equal(closed({ committedAt: after, target: 'b_es6_0' }), 'merged', 'made for the branch it landed on');
  assert.equal(closed({ target: 'b_es6_0.rel1' }), 'merged', 'a snapshot of that branch');
  assert.equal(closed({ committedAt: after, target: 'b_es6_0.rel1' }), undefined);
  assert.equal(closed({ target: 'b_es7_0', branches: ['b_es6_0', 'b_es7_0'] }), undefined, 'made for the neighbouring branch');
  assert.equal(closed({ branches: ['b_es6_0', 'b_es7_0'] }), undefined, 'it can be a backport to the other branch');
  assert.equal(closed({ committedAt: after, sha: sha('f') }), 'merged', 'the very commit that landed');
  assert.equal(closed({ target: 'b_es7_0', sha: sha('f') }), undefined, 'an identical SHA belongs to a different target');
  assert.equal(closed({ branches: ['b_es6_0', 'b_es7_0'], sha: sha('f') }), undefined, 'an ambiguous target stays open');
  assert.equal(closed({ branches: ['b_es7_0'] }), undefined, 'a backport elsewhere');
  assert.equal(closed({ branches: undefined }), undefined, 'the branches are not known');
  assert.equal(closed({ changeId: undefined }), undefined);
  const other = new GerritLinks(options); await other.load();
  assert.equal(other.closed(PROJECT, commit), 'merged', 'the date is saved');

  status = 'ABANDONED'; links.entries.clear(); await links.check(PROJECT, [commit], root);
  assert.equal(closed(), 'abandoned');
  await other.load();
  assert.equal(other.closed(PROJECT, commit), undefined, 'even a recent cached abandonment needs a check');
  assert.equal(other.stale(PROJECT, commit), true);
  links.now = () => Date.now() + FRESH;
  assert.equal(closed(), undefined, 'the confirmation expires');
  links.now = Date.now;
  status = 'NEW'; links.entries.clear(); await links.check(PROJECT, [commit], root);
  assert.equal(closed(), undefined);
  // An answer about an open change may be as old as the caller allows; a failure is retried soon.
  const at = Date.now(); links.now = () => at + FRESH + 1000;
  assert.deepEqual([links.stale(PROJECT, commit), links.stale(PROJECT, commit, 3600000)], [true, false]);
  links.entries.set(links.key(PROJECT, id('1')), { error: true, checkedAt: at });
  assert.equal(links.stale(PROJECT, commit, 3600000), true);
});

test('the own change does not depend on the order of the answer: a branch before its snapshot, then the newest', () => {
  const list = [{ number: 5, branch: 'b_es6_0', status: 'NEW' }, { number: 9, branch: 'b_es6_0-next', status: 'NEW' },
    { number: 7, branch: 'b_es6_0', status: 'ABANDONED' }, { number: 6, branch: 'b_es6_0', status: 'NEW' }, { number: 99, branch: 'b_es60', status: 'NEW' }];
  for (const changes of [list, [...list].reverse()]) {
    assert.equal(ownChange(changes, { sha: sha('1'), branches: ['b_es6_0', 'b_es6_0-next'] }).number, 6);
  }
  assert.equal(ownChange([], { sha: sha('1') }), undefined);
});

test('report details come from gerrit info and the files a newer patchset changed from gerrit diff', async t => {
  const info = { change_number: '69476', current_patchset: '3', status: 'NEW', owner: 'Rajesh Ghanekar', current_revision: 'a'.repeat(40), mergeable: false,
    jenkins_build: { status: 'SUCCESS' }, ci: { status: 'enforced failures', maloo_vote: -1 },
    reviewers: [{ name: 'Chris Horn', approvals: { 'Code-Review': '+1' } }, { name: 'Maloo', approvals: { Verified: '-1', 'Code-Review': ' 0' } },
      { name: 'Rajesh Ghanekar', approvals: { 'Code-Review': '+1' } }, { name: 'Oleg X', approvals: { 'Code-Review': '-1' } }] };
  assert.deepEqual(changeDetails(info, 69476), { number: 69476, ps: 3, status: 'NEW', owner: 'Rajesh Ghanekar', build: 'passed', tests: 'failed',
    votes: [{ name: 'Chris Horn', value: 1 }, { name: 'Oleg X', value: -1 }], revision: 'a'.repeat(40), mergeable: false }, 'the owner and zero votes are left out');
  assert.equal(Object.hasOwn(changeDetails({ ...info, mergeable: undefined }, 69476), 'mergeable'), false, 'an older gerrit-cli says nothing');
  assert.deepEqual(['passed', 'running'], [changeDetails({ ...info, ci: { maloo_vote: 1 } }, 69476).tests, changeDetails({ ...info, ci: {} }, 69476).tests]);
  assert.equal(changeDetails({ ...info, jenkins_build: { status: 'FAILURE' } }, 69476).build, 'failed');
  assert.equal(changeDetails({ ...info, jenkins_build: undefined }, 69476).build, 'none');
  assert.equal(changeDetails(info, 1), undefined, 'another change is refused');

  const dir = await temporary(t);
  const cli = await script(dir, 'gerrit', `
    const args=process.argv.slice(2);
    if(args.join(' ')!=='diff https://review.whamcloud.com/69476 2 3'||process.env.GERRIT_URL!=='https://review.whamcloud.com')process.exit(4);
    console.log(JSON.stringify({change_number:69476,patchset_a:2,patchset_b:3,files:[{path:'lipe/src/lpurge.c',status:'M'},{path:'new.c',old_path:'old.c',status:'R'},{path:'/COMMIT_MSG',status:'M'}]}));
  `);
  assert.deepEqual(await readPatchsetFiles(cli, 69476, 2, 3, dir), ['lipe/src/lpurge.c', 'new.c', 'old.c', '/COMMIT_MSG']);
  await assert.rejects(readPatchsetFiles(cli, 69476, 1, 3, dir), /Could not compare/);
});

test('a change conflicts with its branch when Gerrit cannot merge it and no change below it is open', async t => {
  const dir = await temporary(t), file = path.join(dir, 'answers.json'), log = path.join(dir, 'asked');
  const cli = await script(dir, 'gerrit', `
    const fs=require('fs'),[command,url]=process.argv.slice(2),answer=JSON.parse(fs.readFileSync(${JSON.stringify(file)}))[command];
    fs.appendFileSync(${JSON.stringify(log)},command+' ');
    if(!answer||url!=='https://review.whamcloud.com/68890'){console.log('GERRIT_PASS=secret');process.exit(2);}
    console.log(JSON.stringify(answer));
  `);
  const change = (change_number, status = 'NEW') => ({ change_number, status, patchset: 1, current_patchset: 1 }), own = change(68890);
  const info = { change_number: 68890, current_patchset: 5, status: 'NEW', mergeable: false };
  const asked = async (series, extra = {}) => {
    await fs.writeFile(file, JSON.stringify({ info: { ...info, ...extra }, ...(series ? { related: { change_number: 68890, series } } : {}) })); await fs.writeFile(log, '');
    const conflict = await branchConflict(cli, 68890, 5, dir);
    return [conflict, (await fs.readFile(log, 'utf8')).trim()];
  };
  assert.deepEqual(await asked([]), [true, 'info related'], 'a change of its own');
  // Gerrit names a series from its top down.
  assert.deepEqual(await asked([change(3), change(2), own, change(1)]), [false, 'info related'], 'it waits for the open one below');
  assert.deepEqual(await asked([change(3), change(2), own]), [true, 'info related'], 'the lowest of a series: those above build on it');
  assert.deepEqual(await asked([change(2), own, change(1, 'MERGED')]), [true, 'info related'], 'the one below landed');
  assert.deepEqual(await asked([own, change(1, 'ABANDONED')]), [true, 'info related'], 'or never will');
  assert.deepEqual(await asked([own, change(2, 'MERGED'), change(1)]), [false, 'info related'], 'an open one further down');
  // Only a conflict needs the second question.
  assert.deepEqual(await asked(undefined, { mergeable: true }), [false, 'info']);
  for (const extra of [{ mergeable: undefined }, { mergeable: null }, { status: 'MERGED' }, { current_patchset: 6 }]) assert.deepEqual(await asked(undefined, extra), [undefined, 'info'], 'not said about this open patchset');
  await assert.rejects(asked(undefined), { message: 'Could not read the related changes.' });
  for (const series of ['x', {}, [change(1)]]) await assert.rejects(asked(series), { message: 'Gerrit CLI returned invalid related changes.' });
});

test('one Gerrit search tells what landed in a project since a time, on which branch', async t => {
  const dir = await temporary(t), file = path.join(dir, 'answer.json');
  const cli = await script(dir, 'gerrit', `
    const args=process.argv.slice(2);
    if(args.join(' ')!=='search --limit 200 status:merged project:ex/lustre-release mergedafter:"2026-10-18 09:05:07"')process.exit(4);
    process.stdout.write(require('fs').readFileSync(${JSON.stringify(file)}));
  `);
  const landed = async changes => { await fs.writeFile(file, JSON.stringify({ changes })); return landedSince(cli, 'ex/lustre-release', Date.parse('2026-10-18T09:05:07.900Z'), dir); };
  assert.deepEqual(await landed([]), []);
  assert.deepEqual(await landed([{ number: 1, branch: 'b_es7_0', submitted: '2026-10-18 09:30:00.000000000' }, { number: 2, branch: 'master' }]),
    [{ branch: 'b_es7_0', at: Date.parse('2026-10-18T09:30:00Z') }, { branch: 'master', at: undefined }]);
  await assert.rejects(landed(Array.from({ length: 200 }, (_, number) => ({ number, branch: 'master' }))), /Too many/, 'there may be more');
  await assert.rejects(landed(1), /invalid search result/);
});

test('one Gerrit search gives the status of many changes, and those it no longer shows are missing', async t => {
  const dir = await temporary(t);
  const cli = await script(dir, 'gerrit', `
    const args=process.argv.slice(2);
    if(args.join(' ')!=='search --limit 3 change:1 OR change:2 OR change:3'||process.env.GERRIT_URL!=='https://review.whamcloud.com')process.exit(4);
    console.log(JSON.stringify({query:args[3],count:2,changes:[{number:1,status:'MERGED'},{number:2,status:'NEW'},{number:7,status:'ABANDONED'}]}));
  `);
  assert.deepEqual([...await searchChanges(cli, [1, 2, 3, 2], dir)], [[1, 'MERGED'], [2, 'NEW'], [3, 'MISSING']]);
  assert.deepEqual([...await searchChanges(cli, [], dir)], []);
  const failing = await script(dir, 'failing', `console.log('GERRIT_PASS=secret');process.exit(2);`);
  await assert.rejects(searchChanges(failing, [1], dir), error => { assert.equal(error.message, 'Could not search Gerrit.'); return true; });
  const garbled = await script(dir, 'garbled', `console.log('{"changes": 1}');`);
  await assert.rejects(searchChanges(garbled, [1], dir), /invalid search result/);
});
