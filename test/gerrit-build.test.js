'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { temporary, script, until } = require('./helpers');
const { setup } = require('./review-host');
const { GerritQueue } = require('../src/gerrit-queue');
const { ANSWER, buildRequest, lastWordIsBuild, lastWords, needsBuild, waitsForBuild, sendBuilds } = require('../src/gerrit-build');

const PROJECT = 'fs/lustre-release', ME = 'Me Reviewer';
const gerritTime = iso => `${iso.slice(0, 10)} ${iso.slice(11, 19)}.000000000`;
const said = (at, message, author = ME, patch_set = 3) => ({ updated: `2026-10-17 ${at}:00.000000000`, message, author, patch_set });
const iso = at => `2026-10-17T${at}:00.000Z`;

test('BUILD asks for a build only as that very word, until Jenkins answers', () => {
  const data = { timeline: [said('10:00', 'BUILD', 'Ann', 2), said('11:00', 'BUILD', 'Ann'), said('12:00', 'Please BUILD this'), said('12:10', 'build'), said('12:20', ' BUILD\n', 'Bob')] };
  assert.equal(buildRequest(data, 3), iso('12:20'), 'by anyone');
  assert.equal(buildRequest(data, 2), iso('10:00'), 'of its own patchset');
  assert.equal(buildRequest(data, 3, iso('12:15')), iso('12:20'));
  assert.equal(buildRequest(data, 3, iso('12:20')), undefined, 'Jenkins has answered since');
  for (const broken of [undefined, {}, { timeline: 'x' }, { timeline: [null, { patch_set: 3, message: 'BUILD', updated: 'soon' }] }]) assert.equal(buildRequest(broken, 3), undefined);

  const now = Date.now(), asked = ago => new Date(now - ago).toISOString();
  const cases = [['failed', 'failed', undefined, true], ['none', 'running', undefined, true], ['none', 'passed', undefined, false], ['running', 'running', undefined, false], ['passed', 'failed', undefined, false],
    ['failed', 'failed', asked(60000), false], ['none', 'running', asked(ANSWER - 60000), false], ['failed', 'failed', asked(ANSWER + 60000), true]];
  for (const [build, ci, buildAsked, needs] of cases) assert.equal(needsBuild({ build, ci, buildAsked }, now), needs, `${build}, CI ${ci}, asked ${buildAsked}`);
  assert.equal(waitsForBuild({ build: 'running', ci: 'running', buildAsked: asked(1000) }, now), false, 'it runs: nothing to wait for');
});

test('what I said before BUILD is found among comments and votes', () => {
  const data = { timeline: [said('08:00', 'Looks odd'), said('09:00', 'Please check', 'Ann'), said('10:00', 'BUILD'), said('12:00', 'BUILD')] };
  const votes = list => ({ ...data, messages: list.map(([at, message, author = ME]) => ({ date: `2026-10-17 ${at}:00.000000000`, message, author })) });
  assert.deepEqual([lastWordIsBuild(data, ME, iso('12:00')), lastWordIsBuild(data, ME, iso('08:00')), lastWordIsBuild(data, 'Ann', iso('12:00')), lastWordIsBuild(data, ME, undefined)], [true, false, false, false]);
  assert.equal(lastWords(votes([]), ME), iso('08:00'));
  assert.equal(lastWords(votes([['11:00', 'Patch Set 3: Code-Review+1'], ['11:30', 'Hashtag added: x'], ['11:40', 'Patch Set 3: Code-Review-1', 'Ann'], ['12:00', 'Patch Set 3:\n\n(1 comment)']]), ME), iso('11:00'), 'a vote without a comment');
  assert.equal(lastWords(votes([['12:00', 'Patch Set 3: Code-Review+1\n\n(1 comment)']]), ME), iso('12:00'), 'a vote sent together with BUILD');
  for (const message of ['Uploaded patch set 4.', 'Uploaded patch set 4: Patch Set 3 was rebased.', 'Patch Set 4: Patch Set 3 was rebased', 'Patch Set 4: Commit message was updated.', 'Patch Set 1: Cherry Picked from branch master.', 'Topic set to x', 'Topic x removed'])
    assert.equal(lastWords(votes([['11:00', message]]), ME), iso('08:00'), `${message}: said by Gerrit`);
  assert.equal(lastWords({ timeline: [said('10:00', 'BUILD')], messages: [] }, ME), undefined);
});

// The lists over a Gerrit of made-up changes, which gets comments and answers.
async function world(t) {
  const root = await temporary(t), state = { clock: Date.parse('2026-10-18T12:00:00.000Z'), changes: {}, posted: [], reads: 0, refreshes: 0, connected: true };
  const at = () => gerritTime(new Date(state.clock).toISOString());
  const add = (number, build, extra = {}) => { state.changes[number] = { number, build, ps: 3, comments: [], votes: [], updated: '2026-10-17 10:00:00.000000000', ...extra }; };
  const comment = (number, author, message) => { const change = state.changes[number]; change.comments.push({ updated: at(), message, author, patch_set: change.ps }); change.updated = at(); };
  const last = change => [...change.comments, ...change.votes].filter(entry => entry.author === ME).map(entry => entry.updated || entry.date).sort().at(-1) || '';
  const record = change => ({ number: change.number, subject: `LU-${change.number} change`, project: PROJECT, branch: 'master', status: 'NEW', ps: change.ps, owner: 'Owner', owner_id: 1, updated: change.updated,
    ps_created: '2026-10-16 10:00:00.000000000', ps_history: Array.from({ length: change.ps }, (_, index) => ({ ps: index + 1, date: `2026-10-${14 + index} 10:00:00.000000000` })),
    build: { state: change.build, when: change.build === 'NONE' ? '' : change.when || '2026-10-17 09:00:00.000000000' }, test: { state: 'NONE' }, gate: change.build === 'FAILURE' ? 'FAIL' : change.build === 'SUCCESS' ? 'OK' : 'PENDING',
    review: { humans: [], my_vote: 0, prior_vote: null }, activity: { me: last(change) } });
  const options = { file: path.join(root, 'gerrit-reviews.json'), dataDir: path.join(root, 'dashboard'), findDashboard: async () => 'dashboard', findGerrit: async () => 'gerrit', now: () => state.clock,
    refresh: async (binary, { dataDir }) => {
      state.refreshes++;
      if (state.broken) throw new Error('Gerrit is away.');
      const directory = path.join(dataDir, 'users', 'me');
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(path.join(directory, 'snapshot.json'), JSON.stringify({ self: { account_id: 930, name: ME }, projects: [PROJECT], reviews: { all: Object.values(state.changes).map(record) } }));
      await state.during?.();
    },
    discussion: async (binary, number) => { state.reads++; if (state.silent) throw new Error('no answer'); const { comments, votes } = state.changes[number]; return { timeline: comments, messages: votes }; } };
  // Conflicts are read beside the lists and have their own test.
  const queue = () => Object.assign(new GerritQueue(options), { checkConflicts: () => {} }), a = queue();
  const send = (changes, extra = {}) => sendBuilds({ queue: a, project: PROJECT, cwd: root, changes: changes.map(entry => Array.isArray(entry) ? { number: entry[0], ps: entry[1] } : { number: entry, ps: 3 }), lock: path.join(root, 'build'),
    find: async () => 'gerrit', check: async () => state.connected ? { status: 'connected' } : { status: 'disconnected', message: 'Sign in.' },
    post: async (binary, number) => { state.posted.push(number); comment(number, ME, 'BUILD'); }, ...extra });
  const refresh = (which = a) => { state.clock += 60000; return which.refresh(PROJECT, root); };
  const find = (number, which = a) => { const data = which.get(PROJECT); for (const list of ['waiting', 'progress']) { const item = data[list].find(entry => entry.number === number); if (item) return { list, ...item }; } };
  return { state, add, comment, at, a, queue, send, refresh, find, root };
}
const outcome = results => results.map(({ number, result, reason }) => [number, result, ...(reason ? [reason] : [])]);

test('BUILD goes only to patchsets whose build failed or never ran, as Gerrit has them now', async t => {
  const { state, add, send, refresh, find } = await world(t);
  for (const [number, build] of [[1, 'FAILURE'], [2, 'NONE'], [3, 'SUCCESS'], [4, 'BUILDING'], [5, 'ABORTED'], [6, 'FAILURE'], [7, 'FAILURE'], [8, 'FAILURE']]) add(number, build);
  await refresh();
  // Since the lists were read: a build passed, a newer patchset came, a change was merged.
  state.clock += 60000;
  state.changes[6].build = 'SUCCESS'; state.changes[7].ps = 4; delete state.changes[8];
  assert.deepEqual(outcome(await send([1, 2, 3, 4, 5, 6, 7, 8])), [[1, 'sent'], [2, 'sent'], [3, 'left', 'the build passed'], [4, 'left', 'the build is running'], [5, 'sent'],
    [6, 'left', 'the build passed'], [7, 'left', 'PS 4 is current now'], [8, 'left', 'no longer in your lists']]);
  assert.deepEqual(state.posted, [1, 2, 5]);
  assert.ok(waitsForBuild(find(1), state.clock));
  assert.equal(find(1).list, 'waiting', 'it waits for my review as before');
});

test('BUILD is not sent twice, by this window or another, until Jenkins answers', async t => {
  const { state, add, comment, at, send, refresh, find, queue, root } = await world(t);
  t.mock.method(Date, 'now', () => state.clock);
  add(1, 'FAILURE'); add(2, 'FAILURE');
  await refresh();
  state.clock += 60000;
  comment(2, 'Ann', 'BUILD');
  assert.deepEqual(outcome(await send([1, 2])), [[1, 'sent'], [2, 'left', 'BUILD was already sent']]);
  assert.deepEqual(outcome(await send([1])), [[1, 'left', 'BUILD was already sent']]);
  const other = queue();
  await other.load();
  assert.ok(waitsForBuild(find(1, other), state.clock), 'other windows show it at once');
  assert.deepEqual(outcome(await sendBuilds({ queue: other, project: PROJECT, cwd: root, changes: [{ number: 1, ps: 3 }], lock: path.join(root, 'build'), find: async () => 'gerrit', check: async () => ({ status: 'connected' }),
    post: async () => assert.fail('sent twice') })), [[1, 'left', 'BUILD was already sent']]);

  // What Gerrit says replaces what this window noted, and stays without news.
  await refresh();
  const { reads } = state;
  await refresh();
  assert.equal(state.reads, reads, 'comments are not read again');
  assert.ok(waitsForBuild(find(1), state.clock));
  // Jenkins starts, then fails again: a new BUILD is due.
  state.clock += 60000;
  Object.assign(state.changes[1], { build: 'BUILDING', when: at(), updated: at() });
  await refresh();
  assert.deepEqual([find(1).build, find(1).buildAsked], ['running', undefined]);
  Object.assign(state.changes[1], { build: 'FAILURE', when: at(), updated: at() });
  await refresh();
  assert.deepEqual(outcome(await send([1])), [[1, 'sent']]);
  assert.deepEqual(state.posted, [1, 1]);
  // Jenkins lost the other request.
  state.clock += ANSWER;
  assert.deepEqual(outcome(await send([2])), [[2, 'sent']]);
});

test('a change that waits for its build counts as running CI, and as failed again without an answer', async t => {
  const { state, add, at, a, send, refresh, find, queue } = await world(t);
  for (const number of [1, 2, 3]) add(number, 'FAILURE');
  add(4, 'SUCCESS');
  await refresh();
  const view = (which = a) => which.get(PROJECT).waiting.map(item => [item.number, item.ci, item.ciFailed, item.ciRunning]);
  const failed = number => [number, 'failed', true, false], running = number => [number, 'running', false, true], passed = number => [number, 'passed', false, false];
  assert.deepEqual(view(), [passed(4), failed(1), failed(2), failed(3)]);
  await send([2]);
  const waits = [passed(4), running(2), failed(1), failed(3)];
  assert.deepEqual(view(), waits, 'at once, and above the failed ones');
  assert.equal(find(2).build, 'failed', 'how the last build ended stays known');
  const other = queue();
  await other.load();
  assert.deepEqual(view(other), waits, 'in every window');
  await refresh();
  assert.deepEqual(view(), waits);
  const before = state.clock;
  state.clock = Date.parse(find(2).buildAsked) + ANSWER;
  assert.deepEqual(view(), [passed(4), failed(2), failed(1), failed(3)], 'no answer came');
  assert.equal(needsBuild(find(2), state.clock), true);
  // Jenkins starts: the change does not move.
  state.clock = before;
  Object.assign(state.changes[2], { build: 'BUILDING', when: at(), updated: at() });
  await refresh();
  assert.deepEqual([view(), find(2).build], [waits, 'running']);
});

test('a lost answer is looked up in Gerrit, and nothing more is sent while Gerrit is silent', async t => {
  const { state, add, comment, send, refresh, find } = await world(t);
  for (const number of [1, 2, 3, 4]) add(number, 'FAILURE');
  await refresh();
  const log = [], refused = () => Object.assign(new Error('GERRIT_PASS=made-up'), { code: 1, output: 'GERRIT_PASS=made-up' });
  assert.deepEqual(outcome(await send([1, 2], { log: line => log.push(line), post: async (binary, number) => { if (number === 1) comment(1, ME, 'BUILD'); throw refused(); } })), [[1, 'sent'], [2, 'failed']]);
  assert.deepEqual([!!find(1).buildAsked, !!find(2).buildAsked], [true, false]);
  assert.ok(log.length && !log.join().includes('made-up'), 'the output of gerrit-cli stays out of the log');
  const tried = [];
  assert.deepEqual(outcome(await send([2, 3, 4], { post: async (binary, number) => { tried.push(number); state.silent = true; throw refused(); } })), [[2, 'unknown'], [3, 'failed'], [4, 'failed']]);
  assert.deepEqual(tried, [2]);
});

test('without a connection, a fresh list or with drafts only, nothing is sent', async t => {
  const { state, add, send, refresh } = await world(t);
  add(1, 'FAILURE');
  await refresh();
  state.connected = false;
  await assert.rejects(send([1]), /not connected, so BUILD was not sent\. Sign in\./);
  state.connected = true; state.clock += 60000; state.broken = true;
  await assert.rejects(send([1]), /Gerrit is away/);
  state.broken = false;
  process.env.GERRIT_CLI_MODE = 'drafts';
  try { await assert.rejects(send([1]), /a draft starts no build/); } finally { delete process.env.GERRIT_CLI_MODE; }
  assert.deepEqual(state.posted, []);
  assert.deepEqual(outcome(await send([1])), [[1, 'sent']], 'the lock was given back');
});

test('my BUILD is no review: the change keeps its list, and what is new since my review', async t => {
  const { state, add, comment, send, refresh, find } = await world(t);
  add(1, 'FAILURE');
  // Reviewed at patchset 2, a newer one came; the other has an answer of its owner.
  add(2, 'FAILURE', { comments: [{ updated: '2026-10-15 12:00:00.000000000', message: 'Please fix', author: ME, patch_set: 2 }] });
  add(3, 'FAILURE', { votes: [{ date: '2026-10-16 12:00:00.000000000', message: 'Patch Set 3: Code-Review-1', author: ME }],
    comments: [{ updated: '2026-10-16 13:00:00.000000000', message: 'Done', author: 'Owner', patch_set: 3 }] });
  await refresh();
  const view = () => [1, 2, 3].map(number => { const { list, kind, lastMine } = find(number); return [list, kind, lastMine]; }), before = view();
  assert.deepEqual(before.map(([list, kind]) => [list, kind]), [['waiting', 'waiting'], ['progress', 'newps'], ['progress', 'replied']]);
  await send([1, 2, 3]);
  await refresh();
  assert.deepEqual(view(), before);
  // Without news the comments are not read again, and a second BUILD, by hand, changes nothing either.
  await refresh();
  assert.deepEqual(view(), before);
  for (const number of [1, 2, 3]) comment(number, ME, 'BUILD');
  await refresh();
  assert.deepEqual(view(), before);
  // Gerrit cannot say what I said before: found out by the next refresh.
  comment(1, ME, 'BUILD'); state.silent = true;
  await refresh();
  state.silent = false;
  await refresh();
  assert.deepEqual(view(), before);
  // A real comment is a review, as ever.
  state.clock += 60000;
  comment(1, ME, 'This leaks');
  await refresh();
  assert.deepEqual([find(1).list, find(1).kind], ['progress', 'author']);
});

test('BUILD sent while another window reads Gerrit is not forgotten', async t => {
  const { state, add, refresh, find, queue, root } = await world(t);
  add(1, 'FAILURE');
  await refresh();
  const other = queue();
  await other.load();
  state.during = async () => { state.clock += 1000; await other.markBuild(PROJECT, 1, 3); };
  await refresh();
  assert.ok(find(1).buildAsked);
  await other.markBuild(PROJECT, 1, 2);
  assert.ok(root && find(1).buildAsked, 'another patchset is not marked');
});

// The whole extension, with programs in place of gerrit and gerrit-dashboard.
// What the stand-in for gerrit is asked to say is written down, never sent.
test('Send Build works on the ticked changes of the open list only', async t => {
  const context = await setup(t), { repo, file, activate } = context;
  const items = Object.fromEntries([[501, 'FAILURE'], [502, 'SUCCESS'], [503, 'FAILURE'], [504, 'FAILURE']].map(([number, build]) => [number, { build, comments: number === 504 ? [said('08:00', 'Please fix')] : [] }]));
  const gerrit = async () => fs.writeFile(file('gerrit.json'), JSON.stringify(items));
  await gerrit();
  const read = `const fs=require('fs'),path=require('path'),args=process.argv.slice(2),file=${JSON.stringify(file('gerrit.json'))},items=JSON.parse(fs.readFileSync(file,'utf8'));`;
  const bin = path.join(repo.directory, 'tools', 'bin');
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(bin, '..', 'pyvenv.cfg'), '# test environment');
  const gerritPath = await script(bin, 'gerrit-build', `${read}
    const number=Number(/(\\d+)$/.exec(args[1])?.[1]);
    if(args[0]==='--version')console.log('gerrit 0.7.5');
    else if(args[0]==='check')console.log(JSON.stringify({status:'connected',message:'made up',authenticated:true}));
    else if(args[0]==='info')console.log(JSON.stringify({change_number:number,project:${JSON.stringify(PROJECT)},branch:'master',status:'NEW',subject:'LU-'+number+' change',owner:'Owner',current_patchset:3,patchsets:[{number:3}],current_revision:'a'.repeat(40)}));
    else if(args[0]==='comments')console.log(JSON.stringify({threads:items[number].comments.map(({author,...said})=>({root_comment:{...said,author:{name:author}},replies:[]})),review_messages:[]}));
    else process.exit(4);`);
  await script(bin, 'python3', `${read}const number=Number(args[4]);
    if(args[0]==='-I' && args[1]==='-B' && path.basename(args[2])==='gerrit-build.py'){
      fs.appendFileSync(${JSON.stringify(file('said.jsonl'))},JSON.stringify(args)+'\\n');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,300);
      const at=new Date().toISOString();items[number].comments.push({updated:at.slice(0,10)+' '+at.slice(11,19)+'.000000000',message:'BUILD',author:${JSON.stringify(ME)},patch_set:3});
      fs.writeFileSync(file,JSON.stringify(items));console.log('sent');
    } else process.exit(4);`);
  const gerritDashboardPath = await script(repo.directory, 'dashboard', `${read}
    if(args[0]==='--version'){console.log('gerrit-dashboard 0.7.8');process.exit(0);}
    const reviews=Object.entries(items).map(([number,{build,comments}])=>({number:Number(number),subject:'LU-'+number+' change',project:${JSON.stringify(PROJECT)},branch:'master',status:'NEW',ps:3,owner:'Owner',owner_id:1,
      updated:comments.at(-1)?.updated||'2026-10-16 10:00:00',ps_history:[{ps:3,date:'2026-10-16 10:00:00'}],build:{state:build,when:'2026-10-16 11:00:00'},test:{state:build==='SUCCESS'?'PASS':'NONE'},gate:build==='SUCCESS'?'OK':'FAIL',review:{humans:[],my_vote:0},activity:{me:comments.at(-1)?.updated||''}}));
    const dir=path.join(process.env.GD_DATA_DIR,'users','me');fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,'snapshot.json'),JSON.stringify({self:{account_id:930,name:${JSON.stringify(ME)}},projects:[${JSON.stringify(PROJECT)}],reviews:{all:reviews}}));`);
  const told = [], sentTo = async () => (await fs.readFile(file('said.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map(JSON.parse);
  const { receive, last, errors, stop } = await activate(undefined, message => { told.push(message); }, { gerritPath, gerritDashboardPath });
  try {
    await receive({ type: 'section', value: 'gerritPatches' });
    await receive({ type: 'patchesTab', value: 'waiting' });
    await until(() => last().queue.loaded && !last().queue.refreshing);
    const find = number => [...last().queue.waiting, ...last().queue.progress].find(item => item.number === number);
    assert.deepEqual([last().queue.waiting.map(item => [item.number, item.canBuild]), last().queue.progress.map(item => [item.number, item.canBuild])], [[[502, false], [501, true], [503, true]], [[504, true]]]);
    const all = [501, 502, 503, 504].map(number => ({ number, ps: 3 })), sendBuild = (extra = {}) => receive({ type: 'sendBuild', project: PROJECT, tab: 'waiting', changes: all, ...extra });
    await sendBuild();
    assert.deepEqual(await sentTo(), [], 'nothing is ticked');
    for (const number of [501, 502, 504]) await receive({ type: 'queueSelect', number, ps: 3, checked: true });
    await until(() => [501, 502, 504].every(number => find(number).selected));
    for (const wrong of [{ project: 'other/project' }, { project: undefined }, { tab: 'url' }, { changes: 'all' }, { changes: [{ number: 501, ps: 2 }, null] }]) await sendBuild(wrong);
    assert.deepEqual([await sentTo(), told], [[], []]);

    const sending = sendBuild();
    await until(() => last().queue.sendingBuild);
    await sendBuild();
    await sending;
    const message = number => ['-I', '-B', path.resolve(__dirname, '../src/gerrit-build.py'), PROJECT, String(number), '3', 'a'.repeat(40)];
    assert.deepEqual(await sentTo(), [message(501)], 'not one that is built, not ticked or in the other list, and once for two clicks');
    assert.deepEqual([told, last().queue.sendingBuild, find(501).canBuild, !!find(501).buildAsked, find(501).ci], [['BUILD sent to #501.'], false, false, true, 'running']);
    await sendBuild();
    assert.equal((await sentTo()).length, 1, 'it waits for Jenkins');

    await sendBuild({ tab: 'progress' });
    assert.deepEqual([(await sentTo()).at(-1), told.at(-1)], [message(504), 'BUILD sent to #504.']);
    // As Gerrit tells it: what was reviewed stays reviewed, and the rest does not count as reviewed.
    await receive({ type: 'refreshQueue' });
    await until(() => !last().queue.refreshing);
    assert.deepEqual([last().queue.waiting.map(item => item.number).sort(), last().queue.progress.map(item => item.number)], [[501, 502, 503], [504]]);
    assert.deepEqual(errors, []);
  } finally { await stop(); }
});

test('the menu acts on the ticked changes one can see', async () => {
  const page = await fs.readFile(path.join(__dirname, '..', 'media', 'review.js'), 'utf8'), part = (from, to) => { const start = page.indexOf(from), end = page.indexOf(to, start); assert.ok(start > 0 && end > start, from); return page.slice(start, end); };
  const change = (number, extra) => ({ number, owner: 'Ann', selected: true, canBuild: true, ...extra });
  const state = { queue: { waiting: [change(1), change(2, { ciFailed: true }), change(3, { owner: 'Bob' }), change(4, { selected: false }), change(5, { canBuild: false })], progress: [change(6)] },
    queueFilters: { waiting: ['ciFailed'] }, queueAuthors: { waiting: ['Ann'] } };
  const { ticked, toBuild } = Function('state', 'QUEUE_GROUPS', `${part('const hiddenKeys =', '// The authors of a list')}${part('const ticked =', 'function renderActionsMenu')}return { ticked, toBuild };`)(state, {});
  assert.deepEqual([ticked('waiting').map(item => item.number), toBuild('waiting').map(item => item.number), toBuild('progress').map(item => item.number)], [[1, 5], [1], [6]]);
});

test('Send Build checks newer patchsets even five seconds after reading the lists', async t => {
  const { state, add, refresh, send } = await world(t);
  add(1, 'FAILURE');
  await refresh();
  state.clock += 5000;
  state.changes[1].ps = 4;
  assert.deepEqual(outcome(await send([1])), [[1, 'left', 'PS 4 is current now']]);
  assert.deepEqual(state.posted, []);
});

test('a failed comment read keeps another reviewer’s BUILD and blocks unchecked changes', async t => {
  const { state, add, refresh, send, comment, find } = await world(t);
  add(1, 'FAILURE'); add(2, 'FAILURE');
  comment(1, 'Ann', 'BUILD');
  await refresh();
  comment(1, 'Tim', 'Another comment');
  state.silent = true;
  assert.deepEqual(outcome(await send([1, 2])), [[1, 'left', 'BUILD was already sent'], [2, 'failed']]);
  assert.ok(find(1).buildAsked);
  assert.deepEqual(state.posted, []);
});

test('an unconfirmed BUILD survives a restart and prevents immediate retries', async t => {
  const { state, add, send, comment, queue, find } = await world(t);
  add(1, 'FAILURE');
  const first = await send([1], { post: async () => {
    comment(1, ME, 'BUILD');
    state.silent = true;
    throw new Error('answer lost');
  } });
  assert.equal(first[0].result, 'unknown');
  state.clock += 2000;
  const other = queue();
  await other.load();
  assert.ok(find(1, other).buildPending);
  assert.deepEqual(outcome(await send([1], { queue: other })), [[1, 'left', 'BUILD unconfirmed']]);
  assert.equal(state.changes[1].comments.length, 1);
  state.silent = false;
  assert.deepEqual(outcome(await send([1], { queue: other })), [[1, 'left', 'BUILD was already sent']]);
  assert.ok(!find(1, other).buildPending);
});

test('the Python client pins BUILD to the SHA and checks the patchset again', () => {
  execFileSync('python3', ['-I', '-B', '-c', `
import runpy, sys
from types import SimpleNamespace
from unittest.mock import Mock

main = runpy.run_path(sys.argv[1])["main"]
sha = "a" * 40
record = dict(_number=101, project="test/project", status="NEW",
              current_revision=sha, revisions={sha: {"_number": 3}})
client = Mock(url="https://review.whamcloud.com")
client.get_change_detail.return_value = record
sys.modules["gerrit_cli.client"] = SimpleNamespace(GerritCommentsClient=lambda: client)
mode = sys.modules["gerrit_cli.mode"] = SimpleNamespace(is_drafts_mode=lambda: False)
def send():
    return main("test/project", "101", "3", sha)
assert send() == "sent"
client.post_review.assert_called_once_with(change_number=101, revision_id=sha, message="BUILD", unresolved=False, thread=True)
for changed in [dict(current_revision="b" * 40), dict(project="other"),
                dict(revisions={sha: {"_number": 4}}), dict(work_in_progress=True)]:
    client.get_change_detail.return_value = {**record, **changed}
    assert send() == "changed"
client.get_change_detail.return_value = record
mode.is_drafts_mode = lambda: True
assert send() == "unsupported"
client.post_review.assert_called_once()
`, path.resolve(__dirname, '../src/gerrit-build.py')]);
});
