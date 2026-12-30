'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { temporary, script, until } = require('./helpers');
const { GerritQueue, classify, finish, ownerReply, aiReviews, readDiscussion, gerritTime, latestState, updateSince, filters, chosenAuthors, DEFAULT_FILTERS, PROGRESS, AUTO_REFRESH } = require('../src/gerrit-queue');

const ME = 930, OWNER = 1228, PROJECT = 'fs/lustre-release';
const vote = (account_id, value, name = `Reviewer ${account_id}`) => ({ account_id, value, name });
const record = (number, extra = {}) => ({
  number, subject: `LU-${number} llite: change ${number}`, project: PROJECT, branch: 'master', status: 'NEW', wip: false,
  ps: 3, ps_created: '2026-10-16 10:00:00.000000000', updated: '2026-10-17 10:00:00.000000000', owner: 'Patch Owner', owner_id: OWNER,
  ps_history: [{ ps: 1, date: '2026-10-01 10:00:00.000000000' }, { ps: 2, date: '2026-10-08 10:00:00.000000000' }, { ps: 3, date: '2026-10-16 10:00:00.000000000' }],
  build: { state: 'SUCCESS' }, test: { state: 'PASS', failed_tests: [] }, gate: 'OK',
  review: { humans: [], neg: false, my_vote: 0, prior_vote: null }, activity: { me: '', others: '' }, unresolved: 0, ...extra,
});
const review = (extra = {}) => ({ humans: [], neg: false, my_vote: 0, prior_vote: null, ...extra });
const snapshot = () => ({
  schema: 22, self: { account_id: ME, username: 'me', name: 'Me Reviewer' }, projects: [PROJECT],
  reviews: {
    requested: [
      record(101, { review: review({ humans: [vote(5, 1)] }) }),
      record(102, { review: review({ humans: [vote(5, 1), vote(6, 1)] }) }),
      record(103, { test: { state: 'FAIL', failed_tests: [{ name: 'sanity-hsm' }] }, gate: 'FAIL' }),
      record(104, { build: { state: 'BUILDING' }, test: { state: 'NONE' }, gate: 'PENDING' }),
      record(105, { test: { state: 'FAIL', all_failures_retesting: true, failed_tests: [{ name: 'conf-sanity' }] }, gate: 'PENDING' }),
      record(106, { review: review({ humans: [vote(5, 1), vote(6, 1), vote(7, -1)], neg: true }) }),
      record(107, { review: review({ humans: [vote(OWNER, 1, 'Patch Owner'), vote(5, 1)] }) }),
      record(301, { wip: true }), record(302, { status: 'MERGED' }), record(303, { project: 'other/project' }),
      record(304, { owner_id: ME }), record(-1),
    ],
    re_review: [
      record(201, { review: review({ prior_vote: { ps: 2, value: -1, date: '2026-10-09 10:00:00.000000000' } }),
        activity: { me: '2026-10-09 10:00:00.000000000' } }),
      record(101, {}),
    ],
    done: [
      record(202, { activity: { me: '2026-10-17 09:00:00.000000000' } }),
      record(203, { review: review({ my_vote: 1, humans: [vote(ME, 1, 'Me Reviewer'), vote(5, 1)] }), activity: { me: '2026-10-17 09:00:00.000000000' } }),
      record(204, { activity: { me: '2026-10-17 08:00:00.000000000' } }),
    ],
    later: [],
  },
});

test('changes split by whether I already reviewed them, with CI, votes and ready for landing', () => {
  const result = classify(snapshot(), PROJECT);
  assert.equal(result.account, 'Me Reviewer');
  assert.deepEqual(result.waiting.map(item => item.number), [101, 102, 103, 104, 105, 106, 107], 'WIP, merged, other projects and my own changes are left out');
  assert.deepEqual(result.progress.map(item => item.number), [201, 202, 203, 204]);
  const byNumber = Object.fromEntries([...result.waiting, ...result.progress].map(item => [item.number, finish(item)]));
  assert.deepEqual([byNumber[101].plusOther, byNumber[101].ready], [true, false], 'one +1 is not enough');
  assert.equal(byNumber[102].ready, true, 'two +1 from people other than the owner, CI passed');
  assert.deepEqual([byNumber[103].ci, byNumber[103].tests, byNumber[103].failedTests, byNumber[103].ciFailed], ['failed', 'failed', ['sanity-hsm'], true]);
  assert.deepEqual([byNumber[104].ci, byNumber[104].build, byNumber[104].ciRunning], ['running', 'running', true]);
  assert.deepEqual([byNumber[105].ci, byNumber[105].tests], ['running', 'running'], 'failures being retested count as running');
  assert.deepEqual([byNumber[106].negOther, byNumber[106].ready], [true, false], 'any −1 blocks landing');
  assert.deepEqual([byNumber[107].ready, byNumber[107].votes.map(entry => entry.value)], [false, [1]], 'the owner’s own vote does not count');
  assert.deepEqual([byNumber[201].kind, byNumber[201].myPs, byNumber[201].prior], ['newps', 2, { ps: 2, value: -1 }]);
  assert.deepEqual([byNumber[202].kind, byNumber[202].myPs, byNumber[202].noUpdates], ['author', 3, true]);
  assert.deepEqual([byNumber[203].kind, byNumber[203].mine, byNumber[203].ready], ['ready', false, true], 'my +1 counts toward the two votes');
  const replied = finish({ ...result.progress.find(item => item.number === 204), replyAt: '2026-10-18T09:00:00.000Z' });
  assert.deepEqual([replied.kind, replied.noUpdates], ['replied', false], 'an owner reply is an update');
  assert.throws(() => classify({ reviews: {} }, PROJECT), /unknown format/);
  assert.throws(() => classify({ ...snapshot(), projects: ['other/project'] }, PROJECT), /another project/);
});

const upload = (ps, what = '') => ({ message: `${what === 'by button' ? `Patch Set ${ps}: Patch Set ${ps - 1} was rebased` : `Uploaded patch set ${ps}${what && `: ${what}`}.`}\n\nOutdated Votes:\n* Verified+1 (copy condition: "changekind:NO_CODE_CHANGE")\n`, author: 'Patch Owner' });

test('what the patchsets since my review changed is what Gerrit says about each of them', () => {
  const messages = [upload(1), upload(2, 'Patch Set 1 was rebased'), upload(3, 'by button'), upload(4, 'Commit message was updated'), upload(5, 'Patch Set 4 was rebased. Commit message was updated'), upload(6),
    upload(7, 'New patch set was added with same tree, parent, and commit message as Patch Set 6'),
    { message: 'Patch Set 6: Code-Review+1\n\nPatch Set 5 was rebased' }, { message: 'Uploaded patch set 8' }, {}, null];
  const since = (from, to) => updateSince({ messages }, from, to);
  assert.deepEqual([since(1, 2), since(1, 3), since(6, 7)], ['rebase', 'rebase', 'rebase']);
  assert.deepEqual([since(3, 4), since(4, 5), since(1, 5)], ['message', 'message', 'message'], 'one new commit message is more than a rebase');
  assert.deepEqual([since(5, 6), since(1, 6), since(5, 7), since(7, 8)], ['code', 'code', 'code', 'code'], 'new code anywhere since my review counts');
  assert.deepEqual([since(8, 9), updateSince({}, 1, 2), updateSince(undefined, 1, 2)], ['code', 'code', 'code'], 'not told: to be looked at');
});

test('changes in progress are grouped by what is left to do', () => {
  const before = { me: '2026-10-09 10:00:00.000000000' }, after = { me: '2026-10-17 09:00:00.000000000' };
  const mine = (value, ...others) => ({ review: review({ my_vote: value, neg: value < 0, humans: [...(value ? [vote(ME, value)] : []), ...others] }) });
  const kind = (extra, update, more) => {
    const [item] = classify({ ...snapshot(), reviews: { done: [record(1, { activity: before, ...extra })] } }, PROJECT).progress;
    const { kind, myPs, noUpdates, mine } = finish({ ...item, update, ...more });
    return [kind, myPs, noUpdates, mine];
  };
  // Commented on PS 2; the owner uploaded PS 3.
  assert.deepEqual(kind({ unresolved: 1 }, 'code'), ['newps', 2, false, false]);
  assert.deepEqual(kind({ unresolved: 1 }, undefined), ['newps', 2, false, false], 'not known yet');
  assert.deepEqual(kind({ unresolved: 1 }, 'rebase'), ['rebased', 2, false, false]);
  assert.deepEqual(kind({ unresolved: 1 }, 'message'), ['newps', 2, false, false], 'a new commit message can answer a comment');
  assert.deepEqual(kind({}, 'rebase'), ['newps', 2, false, false], 'nothing is left open');
  assert.deepEqual(kind(mine(-1), 'rebase'), ['rebased', 2, false, false], 'my −1 went on with the rebase');
  assert.deepEqual(kind(mine(-1), 'message'), ['newps', 2, false, false]);
  assert.deepEqual(kind({ unresolved: 1 }, 'rebase', { replyAt: '2026-10-18T09:00:00.000Z' })[0], 'replied', 'the owner answered besides');
  assert.deepEqual(kind({ unresolved: 1, activity: after }), ['author', 3, true, false]);
  // Gerrit keeps a vote only while the code is the same.
  assert.deepEqual(kind(mine(1), 'rebase'), ['kept', 2, false, false]);
  assert.deepEqual(kind(mine(1), 'message'), ['kept', 2, false, false]);
  assert.deepEqual(kind(mine(1)), ['kept', 2, false, false]);
  assert.deepEqual(kind({ ...mine(1), activity: after }), ['mine', 3, true, true], 'voted or commented on the current patchset');
  // Ready for landing: CI passed and two positive votes, whoever gave them, or one for a backport.
  const two = [vote(5, 1), vote(6, 1)];
  assert.equal(kind({ ...mine(0, ...two), unresolved: 1 }, 'code')[0], 'ready', 'also without mine');
  assert.equal(kind(mine(1, vote(5, 1)), 'rebase')[0], 'ready');
  assert.equal(kind({ ...mine(1, vote(5, 1)), gate: 'PENDING', test: { state: 'RUNNING' } }, 'rebase')[0], 'kept', 'tests still running');
  assert.equal(kind({ ...mine(1, vote(5, 1)), gate: 'FAIL', test: { state: 'FAIL' }, activity: after })[0], 'mine');
  assert.equal(kind({ review: review({ neg: true, humans: [...two, vote(7, -1)] }), activity: after })[0], 'author', 'a −1 stops it');
  const one = { my_vote: 1, humans: [vote(ME, 1)] }, port = { backport: true, review: review({ ...one, threshold: 1, pass: true }), activity: after };
  assert.equal(kind(port)[0], 'ready');
  assert.equal(kind({ ...port, review: review(one) })[0], 'ready', 'from a dashboard that does not name the threshold');
  assert.equal(kind({ ...port, gate: 'FAIL', test: { state: 'FAIL' } })[0], 'mine', 'a backport needs its tests too');
  assert.equal(kind({ review: review({ ...one, threshold: 2, pass: false }), activity: after })[0], 'mine', 'one vote is not enough for any other change');
  // A conflict with the branch comes before everything: only a rebase helps.
  const conflict = { conflict: true };
  assert.deepEqual(kind({ unresolved: 1 }, 'code', conflict), ['conflict', 2, false, false]);
  assert.deepEqual(kind({ ...mine(1), activity: after }, undefined, conflict), ['conflict', 3, true, false], 'not hidden with my +1');
  assert.equal(kind(port, undefined, conflict)[0], 'conflict');
  // The panel has a heading and a colour for each.
  const media = name => require('node:fs').readFileSync(path.join(__dirname, '..', 'media', name), 'utf8'), page = media('review.js'), css = media('review.css');
  const groups = Function('t', `${page.slice(page.indexOf('const QUEUE_GROUPS ='), page.indexOf('// Collapsed groups are'))}\nreturn QUEUE_GROUPS;`)(text => text);
  assert.deepEqual(groups.progress[1].map(([id]) => id), PROGRESS);
  for (const id of PROGRESS.filter(id => id !== 'author')) assert.ok(css.includes(`.kind-${id} {`) && new RegExp(`\\.group-${id}\\b[^{]*\\{ --group-color`).test(css), id);
});

test('a row tells a rebase from new code', () => {
  const page = require('node:fs').readFileSync(path.join(__dirname, '..', 'media', 'review.js'), 'utf8');
  const from = page.indexOf('const moved ='), code = page.slice(from, page.indexOf('\n}\n', page.indexOf('function stateChips(', from)) + 2);
  const chips = item => Function('t', 'chip', 'element', 'age', 'reviewWord', `${code}\nreturn stateChips;`)((text, values) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]),
    (label, tone) => `${label}|${tone}`, (tag, label) => label, () => '1h', () => 'comments')(item);
  const item = { ps: 5, myPs: 4, myVote: 0 };
  assert.deepEqual(chips({ ...item, kind: 'newps', update: 'code' }), ['PS 4 → 5|newps']);
  assert.deepEqual(chips({ ...item, kind: 'rebased', update: 'rebase' }), ['PS 4 → 5|muted', 'rebase only', 'Comments open|rebased']);
  assert.deepEqual(chips({ ...item, kind: 'kept', update: 'message', myVote: 1 }), ['PS 4 → 5|muted', 'commit message only', '+1 you|ok']);
  assert.deepEqual(chips({ ...item, kind: 'ready', update: 'code', replyAt: 'x' }), ['PS 4 → 5|newps', 'Owner 1h|replied'], 'ready for landing hides nothing that happened');
  assert.deepEqual(chips({ ...item, kind: 'mine', myPs: 5, myVote: 1 }), ['PS 5|ps', '+1 you|ok']);
  assert.deepEqual(chips({ ...item, kind: 'conflict', update: 'code', replyAt: 'x' }), ['PS 4 → 5|newps', 'Merge conflict|bad', 'Owner 1h|replied']);
  assert.deepEqual(chips({ ps: 5, kind: 'waiting', myVote: 0 }), ['PS 5|ps']);
  // The number on the tab: what is new for me, in a change with a conflict too.
  const fresh = Function(`${page.slice(from, page.indexOf('\n', from))}\n${page.slice(page.indexOf('const newCode ='), page.indexOf('\n\n', page.indexOf('const freshItem =')))}\nreturn freshItem;`)();
  assert.deepEqual([{ kind: 'newps' }, { kind: 'replied' }, { kind: 'conflict', update: 'code' }, { kind: 'conflict', update: 'rebase', replyAt: 'x' }].map(extra => fresh({ ...item, ...extra })), [true, true, true, true]);
  assert.deepEqual([{ kind: 'rebased', update: 'rebase' }, { kind: 'kept', replyAt: 'x' }, { kind: 'conflict', update: 'rebase' }, { kind: 'conflict', myPs: 5 }, { kind: 'conflict', update: 'rebase', myVote: 1, replyAt: 'x' }]
    .map(extra => fresh({ ...item, ...extra })), [false, false, false, false, false]);
});

test('one call tells every comment and change message, by name, time and patchset only', async t => {
  const dir = await temporary(t), file = path.join(dir, 'answer.json');
  const cli = await script(dir, 'gerrit', `
    if(process.argv.slice(2).join(' ')!=='comments https://review.whamcloud.com/68890 --all --no-context --include-system')process.exit(4);
    process.stdout.write(require('fs').readFileSync(${JSON.stringify(file)}));
  `);
  const answered = async answer => { await fs.writeFile(file, typeof answer === 'string' ? answer : JSON.stringify(answer)); return readDiscussion(cli, 68890, dir); };
  const said = (name, message, extra) => ({ id: 'a1', author: { name, email: `${name}@example.invalid`, username: name, account_id: 5 }, patch_set: 3, message, ...extra });
  assert.deepEqual(await answered({
    threads: [{ index: 0, root_comment: said('Ann', 'Why?', { updated: '1', file_path: 'a.c' }), replies: [said('Bob', 'Done', { updated: '2' }), said('Ann', 'Thanks', { updated: '4' })] }, { root_comment: said('Cid', 'BUILD', { updated: '3' }) }, null],
    review_messages: [said('Bob', 'Uploaded patch set 3.', { date: '0' }), null],
  }), {
    timeline: [{ patch_set: 3, author: 'Ann', message: 'Why?', updated: '1' }, { patch_set: 3, author: 'Bob', message: 'Done', updated: '2' }, { patch_set: 3, author: 'Ann', message: 'Thanks', updated: '4' },
      { patch_set: 3, author: 'Cid', message: 'BUILD', updated: '3' }, { patch_set: undefined, author: undefined, message: undefined, updated: undefined }],
    messages: [{ patch_set: 3, author: 'Bob', message: 'Uploaded patch set 3.', date: '0' }, { patch_set: undefined, author: undefined, message: undefined, date: undefined }],
  });
  for (const answer of ['GERRIT_PASS=secret', {}, { threads: [] }, { threads: {}, review_messages: [] }]) await assert.rejects(answered(answer), { message: 'Gerrit CLI returned invalid comments.' });
  await fs.rm(file);
  await assert.rejects(readDiscussion(cli, 68890, dir), { message: 'Could not read Gerrit comments.' });
});

test('what a newer patchset changed is read once, only where it matters, and again after an error or an update of the extension', async t => {
  const root = await temporary(t), file = path.join(root, 'global', 'gerrit-reviews.json'), asked = [];
  let clock = Date.parse('2026-10-18T12:00:00.000Z'), silent = true;
  const before = { me: '2026-10-09 10:00:00.000000000' }, after = { me: '2026-10-17 09:00:00.000000000' };
  const data = { ...snapshot(), reviews: { requested: [record(1)], done: [record(2, { activity: before, unresolved: 1 }), record(3, { activity: before, review: review({ my_vote: 1, humans: [vote(ME, 1)] }) }), record(4, { activity: after })] } };
  const queue = new GerritQueue({ file, dataDir: path.join(root, 'dashboard'), findDashboard: async () => 'dashboard', findGerrit: async () => 'gerrit', now: () => clock, conflicts: async () => false,
    discussion: async (binary, number) => { asked.push(number); if (silent) throw new Error('no answer'); return { messages: [upload(3, 'Patch Set 2 was rebased')] }; },
    refresh: async (binary, { dataDir }) => {
      await fs.mkdir(path.join(dataDir, 'users', 'me'), { recursive: true });
      await fs.writeFile(path.join(dataDir, 'users', 'me', 'snapshot.json'), JSON.stringify(data));
    } });
  const refreshed = async () => { clock += 60000; asked.length = 0; await queue.refresh(PROJECT, root); return queue.get(PROJECT).progress.map(item => [item.number, item.kind, item.update]); };
  assert.deepEqual(await refreshed(), [[2, 'newps', undefined], [4, 'author', undefined], [3, 'kept', undefined]], 'without an answer it counts as new code');
  assert.deepEqual(asked.sort(), [1, 2, 3, 4]);
  silent = false;
  const known = [[2, 'rebased', 'rebase'], [4, 'author', undefined], [3, 'kept', 'rebase']];
  assert.deepEqual(await refreshed(), known);
  assert.deepEqual(asked.sort(), [1, 2, 3, 4], 'one call tells all that was said on a change');
  assert.deepEqual(await refreshed(), known);
  assert.deepEqual(asked, [], 'known by now');
  // Saved by an earlier version, which took a kept vote for one on the current patchset.
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  for (const item of saved.projects[PROJECT].progress) { delete item.update; if (item.number === 3) Object.assign(item, { kind: 'mine', mine: true, myPs: 3 }); }
  await fs.writeFile(file, JSON.stringify(saved));
  await queue.load();
  assert.deepEqual(await refreshed(), known);
  assert.deepEqual(asked.sort(), [2, 3]);
  // My review of the newer patchset settles it.
  await queue.markReviewed(PROJECT, 3, 3);
  assert.deepEqual(queue.get(PROJECT).progress.filter(item => item.number === 3).map(item => [item.kind, item.update]), [['mine', undefined]]);
  await queue.dispose();
});

test('a change the account also carries is listed once, when it is a reviewer there too', () => {
  const data = snapshot(), both = ['carry', 'review'];
  data.carry = {
    waiting: [record(68905, { roles: both }), record(66046, { roles: both, activity: { me: '2026-10-17 09:00:00.000000000' } }), record(501, { roles: ['carry'] }), record(502)],
    in_ci: [record(68371, { roles: ['review', 'carry'] }), record(68905, { roles: both }), record(101, { roles: both }),
      record(503, { roles: both, wip: true }), record(504, { roles: both, owner_id: ME }), record(505, { roles: both, status: 'MERGED' }), record(506, { roles: both, project: 'other/project' })],
    parked: null,
  };
  const result = classify(data, PROJECT);
  assert.deepEqual(result.waiting.map(item => item.number), [101, 102, 103, 104, 105, 106, 107, 68905, 68371]);
  assert.deepEqual(result.progress.map(item => item.number), [201, 202, 203, 204, 66046]);
});

test('landing readiness follows the dashboard gate, including backports and outstanding blockers', () => {
  const port = { threshold: 1, pass: true, humans: [vote(5, 1)] };
  const records = [
    record(1, { backport: true, review: port }),
    record(2, { review: { ...port, pass: false } }),
    record(3, { review: port, blockers: [{ kind: 'rebase' }] }),
    record(4, { review: port, gate: 'PENDING' }),
    record(5, { review: { threshold: 3, humans: [vote(5, 1), vote(6, 1)] } }),
  ];
  const { waiting } = classify({ ...snapshot(), reviews: { requested: records } }, PROJECT);
  assert.deepEqual(waiting.map(item => [item.voteThreshold, item.ready]),
    [[1, true], [1, false], [1, false], [1, false], [3, false]]);
});

test('what a review shows of its change is the newest reading of the newest patchset', () => {
  const at = Date.parse('2026-12-21T10:00:00.000Z'), readAt = new Date(at).toISOString();
  const item = { ps: 6, build: 'passed', tests: 'failed', failedTests: ['sanity'], votes: [{ name: 'A', value: -1 }], voteThreshold: 2, replyAt: readAt };
  const details = { ps: 6, build: 'passed', tests: 'passed', votes: [{ name: 'A', value: 1 }], at: at + 1 };
  assert.deepEqual(latestState(undefined, undefined, undefined), {});
  assert.deepEqual(latestState(item, readAt, details), { build: 'passed', tests: 'passed', votes: details.votes, voteThreshold: 2, replyAt: readAt });
  assert.deepEqual(latestState(item, readAt, { ...details, tests: 'failed' }).failedTests, ['sanity']);
  assert.equal(latestState(item, readAt, { ...details, at: at - 1 }).tests, 'failed', 'read before the lists were');
  assert.equal(latestState({ ...item, ps: 7 }, readAt, details).tests, 'failed', 'a newer patchset counts, read earlier or not');
  assert.deepEqual(latestState(item, readAt, { ...details, ps: 7, at: at - 1 }), { build: 'passed', tests: 'passed', votes: details.votes });
});

test('owner replies are the owner’s comments after my last message', () => {
  const timeline = { timeline: [
    { author: 'Patch Owner', updated: '2026-10-17 07:00:00.000000000' },
    { author: 'Other Reviewer', updated: '2026-10-18 11:00:00.000000000' },
    { author: 'Patch Owner', updated: '2026-10-18 09:00:00.000000000' },
  ] };
  assert.equal(ownerReply(timeline, 'Patch Owner', '2026-10-17T08:00:00.000Z'), '2026-10-18T09:00:00.000Z');
  assert.equal(ownerReply(timeline, 'Patch Owner', '2026-10-18T10:00:00.000Z'), undefined);
  assert.equal(ownerReply(timeline, '', undefined), undefined);
  assert.equal(ownerReply({ timeline: 'nope' }, 'Patch Owner'), undefined);
  assert.equal(gerritTime('2026-10-18 09:00:00.000000000'), '2026-10-18T09:00:00.000Z');
  assert.equal(gerritTime('soon'), undefined);
});

test('AI reviews are signed comments or the AI bot’s, grouped per patchset, author and signature', () => {
  const at = time => `2026-10-17 ${time}:00.000000000`;
  const timeline = { timeline: [
    { patch_set: 3, author: 'Chris Horn', updated: at('18:30'), message: '**[AI review - opus]**\n\nThe approach is reasonable.' },
    { patch_set: 3, author: 'Chris Horn', updated: at('18:31'), message: '**[AI review - opus]**\n\n(defect) Check this.' },
    { patch_set: 3, author: 'Andreas', updated: at('19:00'), message: '\\[Lustre Bot - sonnet\\] (nit) Typo.' },
    { patch_set: 3, author: 'Reviewer', updated: at('19:10'), message: '[nit] typo here' },
    { patch_set: 3, author: 'Gerrit AI review for Lustre', updated: at('19:20'), message: 'Possible leak.' },
    { patch_set: 2, author: 'Chris Horn', updated: at('10:00'), message: '**[AI review - opus]** older patchset' },
    { patch_set: 3, author: 'Owner', updated: at('20:00'), message: 'Thanks, [AI review] was right.' },
  ] };
  assert.deepEqual(aiReviews(timeline, 3).map(review => [review.author, review.signature, review.count, review.at]), [
    ['Chris Horn', 'AI review - opus', 2, '2026-10-17T18:31:00.000Z'],
    ['Andreas', 'Lustre Bot - sonnet', 1, '2026-10-17T19:00:00.000Z'],
    ['Gerrit AI review for Lustre', 'Gerrit AI review for Lustre', 1, '2026-10-17T19:20:00.000Z'],
  ], 'a [nit] note and a signature quoted mid-sentence are not AI reviews');
  assert.deepEqual(aiReviews(timeline).map(review => review.patchset), [2, 3, 3, 3]);
  // The longest bot name with every detail of the review.
  const long = `${'Bot '.repeat(20).trim()} - Claude Opus 5.6 (1M context) - Default - lenses - v.0.7.1`;
  assert.deepEqual(aiReviews({ timeline: [{ patch_set: 3, author: 'Andreas', updated: at('18:30'), message: `**[${long}]**\n\nFine.` }] }, 3).map(review => review.signature), [long]);
  assert.deepEqual(aiReviews({ timeline: 'nope' }, 3), []);
});

test('the chosen authors are kept by project and list, as plain names', () => {
  const none = { waiting: [], progress: [] };
  for (const saved of [undefined, null, {}, { 'other/project': { waiting: ['Ann'] } }, { 'a/b': 'Ann' }, { 'a/b': { waiting: 'Ann' } }]) assert.deepEqual(chosenAuthors(saved, 'a/b'), none);
  assert.deepEqual(chosenAuthors({}, 'constructor'), none);
  assert.deepEqual(chosenAuthors({ 'a/b': { waiting: ['Ann', 7, '', 'Ann', ' Bob\n'], elsewhere: ['Eve'] } }, 'a/b'), { waiting: ['Ann', 'Bob'], progress: [] });
});

test('conflicts are read beside the lists, first where a conflict proves the group wrong, for each patchset and again once something landed', async t => {
  const root = await temporary(t), file = path.join(root, 'global', 'gerrit-reviews.json'), asked = [], conflicts = new Set([2, 4]), questions = [], minutes = 60000;
  let clock = Date.parse('2026-10-18T12:00:00.000Z'), landings = [], silent = false, gate;
  const before = { me: '2026-10-09 10:00:00.000000000' }, after = { me: '2026-10-17 09:00:00.000000000' };
  const two = { review: review({ humans: [vote(5, 1), vote(6, 1)] }) }, plus = { review: review({ my_vote: 1, humans: [vote(ME, 1)] }) };
  const many = Array.from({ length: 6 }, (_, index) => record(10 + index, { activity: after }));
  const data = { ...snapshot(), reviews: { requested: [record(1)], done: [...many, record(2, { activity: after, ...two }), record(4, { activity: before, ...plus })] } };
  const options = { file, dataDir: path.join(root, 'dashboard'), findDashboard: async () => 'dashboard', findGerrit: async () => 'gerrit', now: () => clock, discussion: async () => ({}),
    conflicts: async (binary, number, ps) => { asked.push(`${number}/${ps}`); await gate; if (silent) throw new Error('no answer'); return conflicts.has(number); },
    landed: async (binary, project, since) => { questions.push([project, (clock - since) / minutes]); if (!landings) throw new Error('no answer'); return landings.filter(({ at }) => !(at < since)); },
    refresh: async (binary, { dataDir }) => {
      await fs.mkdir(path.join(dataDir, 'users', 'me'), { recursive: true });
      await fs.writeFile(path.join(dataDir, 'users', 'me', 'snapshot.json'), JSON.stringify(data));
    } };
  const queue = new GerritQueue(options), listed = (from = queue) => Object.fromEntries(from.get(PROJECT).progress.map(item => [item.number, item.kind]));
  const refresh = async (later = minutes) => { clock += later; asked.length = 0; await queue.refresh(PROJECT, root); };
  const checked = async later => { await refresh(later); await queue.checkConflicts(PROJECT, root); return listed(); };

  // The refresh is over before the first answer; until then nothing is known.
  let open; gate = new Promise(resolve => { open = resolve; });
  await refresh();
  assert.deepEqual([queue.get(PROJECT).refreshing, listed()[2], listed()[4], listed()[10]], [false, 'ready', 'kept', 'author']);
  assert.ok(queue.get(PROJECT).progress.every(item => !item.conflictAt), 'the panel counts these as not checked yet');
  await until(() => asked.length === 5);
  assert.deepEqual(asked.slice(0, 2).sort(), ['2/3', '4/3'], 'a kept +1 and ready for landing come first');
  // Another window leaves it to this one. A review published meanwhile stays, and is asked about too.
  const other = new GerritQueue(options);
  await other.load(); await other.checkConflicts(PROJECT, root);
  assert.equal(asked.length, 5);
  await queue.markReviewed(PROJECT, 1, 3);
  open(); await queue.checkConflicts(PROJECT, root);
  assert.deepEqual(asked.sort(), ['1/3', '10/3', '11/3', '12/3', '13/3', '14/3', '15/3', '2/3', '4/3'], 'each once');
  assert.deepEqual([listed()[1], listed()[2], listed()[4], listed()[10]], ['author', 'conflict', 'conflict', 'author']);
  assert.ok(queue.get(PROJECT).progress.every(item => item.conflictAt));
  assert.deepEqual(queue.get(PROJECT).progress.filter(item => item.kind === 'conflict').map(item => item.ready), [false, false], 'it cannot land');
  await other.reload();
  assert.deepEqual(listed(other), listed(), 'in every window');

  data.reviews.requested = []; data.reviews.done.splice(0, 5);
  assert.deepEqual([await checked(), asked], [{ 2: 'conflict', 4: 'conflict', 15: 'author' }, []], 'known by now');
  assert.deepEqual(questions, [], 'nothing is old enough to ask what landed');
  // One question tells that the answers still hold: nothing landed, or elsewhere.
  const land = (branch, ago = 1) => landings.push({ branch, at: clock + 30 * minutes - ago * minutes });
  conflicts.add(15); conflicts.delete(2);
  assert.deepEqual([await checked(30 * minutes), asked], [{ 2: 'conflict', 4: 'conflict', 15: 'author' }, []]);
  assert.deepEqual(questions, [[PROJECT, 36]], 'since the answers, and a little before for clocks that differ');
  await checked(); assert.equal(questions.length, 1, 'and that holds as long');
  land('b_other');
  assert.deepEqual([await checked(30 * minutes), asked], [{ 2: 'conflict', 4: 'conflict', 15: 'author' }, []]);
  assert.deepEqual(questions.at(-1), [PROJECT, 36], 'only since the last question');
  await other.reload();
  assert.ok(other.get(PROJECT).progress.every(item => clock - Date.parse(item.branchAt) === 0), 'every window knows');
  // Another change landed: a conflict comes and goes without an update of the change.
  land('master');
  assert.deepEqual(await checked(30 * minutes), { 2: 'ready', 4: 'conflict', 15: 'conflict' });
  assert.deepEqual(asked.length, 3);
  // Asked about in any case after hours, and when Gerrit does not tell what landed.
  landings = []; conflicts.delete(15);
  for (let hour = 0.5; hour < 6; hour += 0.5) assert.deepEqual([(await checked(30 * minutes))[15], asked], ['conflict', []], `after ${hour} hours`);
  assert.deepEqual([(await checked(30 * minutes))[15], asked.length], ['author', 3]);
  conflicts.add(15); landings = undefined;
  assert.deepEqual([(await checked(30 * minutes))[15], asked.length], ['conflict', 3]);
  // A failed check preserves known conflicts without declaring a change ready.
  conflicts.clear(); silent = true;
  assert.deepEqual(await checked(30 * minutes), { 2: 'author', 4: 'conflict', 15: 'conflict' });
  assert.ok(queue.get(PROJECT).progress.every(item => !item.ready && !item.conflictAt));
  assert.equal(asked.length, 3, 'each once, also without an answer');
  silent = false;
  assert.deepEqual(await checked(), { 2: 'ready', 4: 'kept', 15: 'author' });
  // Nothing said about an older patchset counts for a newer one.
  conflicts.add(4); await checked(30 * minutes);
  Object.assign(data.reviews.done.at(-1), { ps: 4, ps_created: '2026-10-18 10:00:00.000000000', updated: '2026-10-18 10:00:00.000000000' });
  silent = true;
  assert.deepEqual([await checked(), asked], [{ 2: 'ready', 4: 'kept', 15: 'author' }, ['4/4']]);
  silent = false;
  assert.deepEqual([await checked(), asked], [{ 2: 'ready', 4: 'conflict', 15: 'author' }, ['4/4']]);
  // Not after a failed refresh, and not for a window that closes.
  clock += 30 * minutes; data.self = {}; asked.length = 0;
  await queue.refresh(PROJECT, root);
  assert.match(queue.get(PROJECT).error, /unknown format/);
  await queue.dispose(); await queue.checkConflicts(PROJECT, root);
  assert.deepEqual(asked, []);
});

test('a list shows the changes that pass both the filter by state and the one by author', () => {
  const page = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'media', 'review.js'), 'utf8');
  const start = page.indexOf('const hiddenKeys ='), end = page.indexOf('const freshItem =');
  assert.ok(start > 0 && end > start);
  const groups = { waiting: ['ci', [['passed', 'CI passed'], ['running', 'CI running'], ['failed', 'CI failed']]], progress: ['kind', [['newps', 'New patchset'], ['mine', 'My +1']]] };
  const lists = state => Function('state', 'LOCALE', 'QUEUE_GROUPS', `${page.slice(start, end)}\nreturn { byAuthor, visibleQueue, authorCounts };`)(state, 'en', groups);
  const change = (number, owner, flags = {}) => ({ number, owner, ci: flags.ciFailed ? 'failed' : flags.ciRunning ? 'running' : 'passed', kind: 'mine', ...flags });
  const queue = { progress: [change(9, 'Ann')], waiting: [change(1, 'Ann'), change(2, 'Ann', { ciFailed: true }), change(3, 'Bob', { ciRunning: true }), change(4, 'Cid'), change(5, 'Cid'), change(6, '')] };
  const shown = (hidden, authors) => lists({ queue, queueFilters: { waiting: hidden }, queueAuthors: { waiting: authors } }).visibleQueue('waiting').map(item => item.number);
  assert.deepEqual(shown([], []), [1, 2, 3, 4, 5, 6], 'nobody chosen: everyone');
  assert.deepEqual(shown([], ['Ann']), [1, 2]);
  assert.deepEqual(shown([], ['Ann', 'Bob']), [1, 2, 3]);
  assert.deepEqual(shown(['ciFailed', 'ciRunning'], []), [1, 4, 5, 6]);
  assert.deepEqual(shown(['ciFailed', 'ciRunning'], ['Ann', 'Bob']), [1], 'both filters at once');
  assert.deepEqual(shown(['ciFailed', 'ciRunning'], ['Bob']), []);

  const { visibleQueue, byAuthor, authorCounts } = lists({ queue, queueFilters: { waiting: ['ciFailed', 'ciRunning'] }, queueAuthors: { waiting: ['Ann', 'Gone'] } });
  assert.deepEqual(visibleQueue('progress').map(item => item.number), [9], 'each list has its own choice');
  assert.deepEqual(byAuthor('waiting').map(item => item.number), [1, 2], 'what the filter by state counts');
  // Counted after the filter by state, whoever is chosen; a chosen author without changes can still be taken back.
  const counted = list => list.map(({ author, total, counts }) => [author, total, ...counts]);
  assert.deepEqual(counted(authorCounts('waiting')), [['Cid', 2, 2, 0, 0], ['Ann', 1, 1, 0, 0], ['Bob', 0, 0, 0, 0], ['Gone', 0, 0, 0, 0]]);
  const all = lists({ queue });
  assert.deepEqual(counted(all.authorCounts('waiting')), [['Ann', 2, 1, 0, 1], ['Cid', 2, 2, 0, 0], ['Bob', 1, 0, 1, 0]], 'by CI, as the groups of Waiting Review');
  assert.deepEqual(counted(all.authorCounts('progress')), [['Ann', 1, 0, 1]], 'by what happened since my review, as those of In progress');

  // Beside the name: a dot of the group's colour and a number, without gaps for the groups the author has nothing in.
  const from = page.indexOf('function authorNumbers('), code = page.slice(from, page.indexOf('\n}\n', from) + 2);
  const element = (tag, text, className) => ({ text, className, children: [], append(...items) { this.children.push(...items); } });
  const drawn = entry => {
    const { numbers, words } = Function('QUEUE_GROUPS', 'element', `${code}\nreturn authorNumbers;`)(groups, element)('waiting', entry);
    return [numbers.text ?? numbers.children.map(cell => [cell.className, cell.title, ...cell.children.map(child => child.text || child.className)]), words];
  };
  assert.deepEqual(drawn({ total: 72, counts: [2, 0, 70] }), [[['group-passed', 'CI passed: 2', 'group-dot', '2'], ['group-failed', 'CI failed: 70', 'group-dot', '70']], ['CI passed: 2', 'CI failed: 70']]);
  assert.deepEqual(drawn({ total: 0, counts: [0, 0, 0] }), ['0', []]);
});

test('filters keep known keys only and default to hiding unfinished CI and my +1', () => {
  assert.deepEqual(filters(undefined), DEFAULT_FILTERS);
  assert.deepEqual(filters({ waiting: ['ready', 'bogus', 'ready'], progress: 'all' }), { waiting: ['ready'], progress: DEFAULT_FILTERS.progress });
  assert.deepEqual(DEFAULT_FILTERS, { waiting: ['ciFailed', 'ciRunning'], progress: ['mine', 'ciFailed', 'ciRunning'] });
});

test('a refresh is shared by windows, reads owner replies once per update and survives tampering', async t => {
  const root = await temporary(t);
  const file = path.join(root, 'global', 'gerrit-reviews.json'), dataDir = path.join(root, 'global', 'gerrit-dashboard');
  let clock = Date.parse('2026-10-18T12:00:00.000Z'), data = snapshot();
  const refreshes = [], reads = [];
  const options = {
    file, dataDir, findDashboard: async () => '/bin/gerrit-dashboard', findGerrit: async () => '/bin/gerrit', now: () => clock, conflicts: async () => false,
    refresh: async (binary, { dataDir: directory, project }) => {
      refreshes.push(project);
      await fs.mkdir(path.join(directory, 'users', 'me'), { recursive: true });
      await fs.writeFile(path.join(directory, 'users', 'me', 'snapshot.json'), JSON.stringify(data));
    },
    discussion: async (binary, number) => {
      reads.push(number);
      return { timeline: number === 204 ? [{ author: 'Patch Owner', updated: '2026-10-18 09:00:00.000000000' }] :
        number === 201 ? [{ author: 'Patch Owner', updated: '2026-10-01 00:00:00.000000000' }] :
        number === 101 ? [{ author: 'Chris Horn', patch_set: 3, updated: '2026-10-17 18:30:58.000000000', message: '**[AI review - opus]**\n\nLooks fine.' },
          { author: 'Me Reviewer', patch_set: 3, updated: '2026-10-17 18:40:00.000000000', message: '**[Lustre Bot]** (defect) Mine.' }] : [] };
    },
  };
  let changes = 0;
  const queue = new GerritQueue({ ...options, changed: () => changes++ });
  await queue.load();
  assert.deepEqual(queue.get(PROJECT), { refreshing: false, error: undefined, loaded: false, refreshedAt: undefined, account: undefined, waiting: [], progress: [] });
  const pending = queue.refresh(PROJECT, root);
  assert.equal(queue.get(PROJECT).refreshing, true);
  assert.equal(queue.refresh(PROJECT, root), pending, 'one refresh at a time');
  await pending;
  let current = queue.get(PROJECT);
  assert.equal(current.error, undefined);
  assert.deepEqual(current.waiting.map(item => [item.number, item.ci]), [[101, 'passed'], [102, 'passed'], [106, 'passed'], [107, 'passed'], [104, 'running'], [105, 'running'], [103, 'failed']]);
  assert.deepEqual(current.progress.map(item => [item.number, item.kind]), [[201, 'newps'], [204, 'replied'], [202, 'author'], [203, 'ready']]);
  assert.equal(current.progress.find(item => item.number === 204).replyAt, '2026-10-18T09:00:00.000Z');
  assert.equal(current.progress.find(item => item.number === 201).replyAt, undefined, 'a reply before my review is not news');
  assert.deepEqual(reads.sort(), [101, 102, 103, 104, 105, 106, 107, 201, 202, 203, 204], 'every change is read once');
  assert.deepEqual(current.waiting.find(item => item.number === 101).aiOthers,
    [{ author: 'Chris Horn', signature: 'AI review - opus', count: 1, at: '2026-10-17T18:30:58.000Z' }], 'my own AI review is left out');
  assert.equal(current.waiting.find(item => item.number === 102).aiOthers, undefined);
  assert.ok(changes >= 2);

  // Another window reads the saved refresh and does not repeat one made seconds ago.
  const other = new GerritQueue(options);
  await other.load();
  assert.deepEqual(other.get(PROJECT).progress, current.progress);
  clock += 5000;
  await other.refresh(PROJECT, root);
  assert.equal(refreshes.length, 1);

  // Later refreshes read comments only for changes updated since.
  clock += 60000; reads.length = 0;
  data.reviews.done[1].updated = '2026-10-18 11:30:00.000000000';
  await queue.refresh(PROJECT, root);
  assert.deepEqual(reads, [203]);
  assert.equal(queue.get(PROJECT).progress.find(item => item.number === 204).replyAt, '2026-10-18T09:00:00.000Z', 'cached reply kept');
  assert.equal(queue.get(PROJECT).waiting.find(item => item.number === 101).aiOthers[0].author, 'Chris Horn', 'cached AI reviews kept');
  assert.equal(await other.reload(), true);

  // Publishing moves a change to In progress at once.
  await queue.markReviewed(PROJECT, 102, 3);
  current = queue.get(PROJECT);
  assert.ok(!current.waiting.some(item => item.number === 102));
  assert.deepEqual(current.progress.filter(item => item.number === 102).map(item => [item.kind, item.myPs, item.ready]), [['ready', 3, true]]);
  await queue.markReviewed(PROJECT, 101, 9);
  assert.ok(queue.get(PROJECT).waiting.some(item => item.number === 101), 'a stale patchset is not marked');

  // The shared file is checked again on load.
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  saved.projects[PROJECT].waiting.push({ number: -5, ps: 1, kind: 'waiting', ci: 'passed' }, { number: 9, ps: 1, kind: 'evil', ci: 'passed' },
    { number: 10, ps: 1, kind: 'waiting', ci: 'passed', subject: 'x'.repeat(5000), votes: [{ name: 'A', value: 9 }] });
  saved.projects['../escape'] = saved.projects[PROJECT];
  await fs.writeFile(file, JSON.stringify(saved));
  await other.load();
  const restored = other.get(PROJECT).waiting.filter(item => item.number === 10);
  assert.deepEqual(restored.map(item => [item.subject.length, item.votes[0].value]), [[300, 2]]);
  assert.ok(!other.get(PROJECT).waiting.some(item => item.number === -5 || item.number === 9));
  assert.equal(other.get('../escape').loaded, false);

  // Failures keep the last refresh and say what to do.
  const missing = new GerritQueue({ ...options, findDashboard: async () => { throw new Error('nope'); } });
  await missing.load();
  await missing.refresh(PROJECT, root);
  assert.match(missing.get(PROJECT).error, /Install gerrit-dashboard/);
  assert.equal(missing.get(PROJECT).errorCode, 'dashboard', 'the view offers the matching fix');
  assert.equal(missing.get(PROJECT).loaded, true);
  missing.findDashboard = async () => { throw Object.assign(new Error('Update gerrit-dashboard to 0.7.0 or newer.'), { code: 'version' }); };
  await missing.refresh(PROJECT, root);
  assert.deepEqual([missing.get(PROJECT).error, missing.get(PROJECT).errorCode, missing.get(PROJECT).loaded], ['Update gerrit-dashboard to 0.7.0 or newer.', 'version', true]);
  clock += 60000; data = {};
  await queue.refresh(PROJECT, root);
  assert.match(queue.get(PROJECT).error, /unknown format/);
  assert.equal(queue.get(PROJECT).waiting.length > 0, true);
  await Promise.all([queue, other, missing].map(entry => entry.dispose()));
});

test('a review published from a window with older lists moves only its own card', async t => {
  const root = await temporary(t), file = path.join(root, 'global', 'gerrit-reviews.json');
  let clock = Date.parse('2026-10-18T12:00:00.000Z'), during = async () => {};
  const data = snapshot();
  data.reviews = { requested: [record(1), record(2)] };
  const options = { file, dataDir: path.join(root, 'dashboard'), findDashboard: async () => 'dashboard', findGerrit: async () => 'gerrit', now: () => clock, discussion: async () => ({}), conflicts: async () => false,
    refresh: async (binary, { dataDir }) => {
      await fs.mkdir(path.join(dataDir, 'users', 'me'), { recursive: true });
      await fs.writeFile(path.join(dataDir, 'users', 'me', 'snapshot.json'), JSON.stringify(data));
      await during();
    } };
  const a = new GerritQueue(options), b = new GerritQueue(options), view = queue => { const { waiting, progress, refreshedAt } = queue.get(PROJECT); return [waiting.map(item => [item.number, item.ps]), progress.map(item => [item.number, item.ps]), refreshedAt]; };
  await b.refresh(PROJECT, root);
  clock += 60000;
  data.reviews.requested[1] = record(2, { ps: 4 });
  await a.refresh(PROJECT, root);
  const refreshed = new Date(clock).toISOString();
  clock += 1000;
  await b.markReviewed(PROJECT, 1, 3);
  await a.reload();
  for (const queue of [a, b]) assert.deepEqual(view(queue), [[[2, 4]], [[1, 3]], refreshed]);
  // The patchset it reviewed is not the current one in the newest lists.
  await b.markReviewed(PROJECT, 2, 3);
  assert.deepEqual(view(b), [[[2, 4]], [[1, 3]], refreshed]);

  // Published while the other window reads Gerrit, which does not say so yet.
  clock += 60000;
  during = async () => { clock += 1000; await b.markReviewed(PROJECT, 2, 4); };
  await a.refresh(PROJECT, root);
  assert.deepEqual(view(a)[1], [[2, 4]], 'an earlier publication Gerrit would have shown by now');
  await Promise.all([a, b].map(entry => entry.dispose()));
});

test('a caller that cannot wait is told that a refresh is running, and gets its result later', async t => {
  const root = await temporary(t);
  let runs = 0, clock = Date.parse('2026-10-18T12:00:00.000Z'), finish, fail;
  const queue = new GerritQueue({ file: path.join(root, 'global', 'gerrit-reviews.json'), dataDir: path.join(root, 'dashboard'),
    findDashboard: async () => '/bin/dashboard', findGerrit: async () => undefined, now: () => clock,
    refresh: async (_binary, { dataDir }) => {
      runs++;
      await new Promise((resolve, reject) => { finish = resolve; fail = () => reject(Object.assign(new Error('Could not read your reviews.'), { code: 'gerrit' })); });
      await fs.mkdir(path.join(dataDir, 'users', 'me'), { recursive: true });
      await fs.writeFile(path.join(dataDir, 'users', 'me', 'snapshot.json'), JSON.stringify(snapshot()));
    } });
  await queue.load();
  const ask = options => queue.settled(PROJECT, root, { wait: 60, ...options });
  let data = await ask();
  assert.deepEqual([data.refreshing, data.loaded, data.error], [true, false, undefined], 'nothing is known yet, and that is said');
  data = await ask();
  assert.deepEqual([data.refreshing, data.loaded], [true, false]);
  await until(() => finish);
  const waiting = ask({ wait: 5000 });
  finish();
  data = await waiting;
  assert.deepEqual([data.refreshing, data.loaded, runs], [false, true, 1], 'reading again waited for the same refresh');
  assert.equal(data.waiting.length > 0, true);
  const { refreshedAt } = data;
  await ask();
  assert.equal(runs, 1, 'and does not start another one');

  finish = fail = undefined; clock += 60000;
  data = await ask({ refresh: true });
  assert.deepEqual([data.refreshing, data.loaded, data.refreshedAt], [true, true, refreshedAt], 'the last lists meanwhile');
  await until(() => fail);
  fail();
  await until(() => !queue.get(PROJECT).refreshing);
  data = await ask();
  assert.deepEqual([data.refreshing, data.error, data.loaded, runs], [false, 'Could not read your reviews.', true, 2]);

  // A failure before the first lists is told as well, not tried over and over.
  const broken = new GerritQueue({ file: path.join(root, 'other', 'gerrit-reviews.json'), dataDir: path.join(root, 'other'), findDashboard: async () => { throw new Error('none'); } });
  await broken.load();
  assert.match((await broken.settled(PROJECT, root)).error, /Install gerrit-dashboard/);
  let again = false;
  broken.findDashboard = async () => { again = true; throw new Error('none'); };
  assert.match((await broken.settled(PROJECT, root)).error, /Install gerrit-dashboard/);
  assert.equal(again, false);
  await broken.settled(PROJECT, root, { refresh: true });
  assert.equal(again, true);
});

test('automatic refreshes run in one window: never while another refreshes, and once per interval', async t => {
  const root = await temporary(t);
  const file = path.join(root, 'global', 'gerrit-reviews.json'), dataDir = path.join(root, 'global', 'gerrit-dashboard');
  let clock = Date.parse('2026-10-18T12:00:00.000Z');
  const refreshes = [];
  let hold;
  const options = {
    file, dataDir, findDashboard: async () => '/bin/gerrit-dashboard', findGerrit: async () => undefined, now: () => clock,
    refresh: async (binary, { dataDir: directory }) => {
      refreshes.push(clock);
      if (hold) await hold;
      await fs.mkdir(path.join(directory, 'users', 'me'), { recursive: true });
      await fs.writeFile(path.join(directory, 'users', 'me', 'snapshot.json'), JSON.stringify(snapshot()));
    },
  };
  const first = new GerritQueue(options), second = new GerritQueue(options);
  await first.refresh(PROJECT, root);
  assert.equal(refreshes.length, 1);
  await second.load();
  clock += 60000;
  await second.refresh(PROJECT, root, { auto: true });
  assert.equal(refreshes.length, 1, 'refreshed a minute ago: nothing to do');
  clock += AUTO_REFRESH;
  let release; hold = new Promise(resolve => { release = resolve; });
  const running = first.refresh(PROJECT, root, { auto: true });
  await new Promise(resolve => setTimeout(resolve, 50));
  await second.refresh(PROJECT, root, { auto: true });
  assert.equal(refreshes.length, 2, 'another window is refreshing: this one leaves it alone');
  assert.equal(second.get(PROJECT).error, undefined, 'and says nothing about it');
  release(); await running; hold = undefined;
  await second.reload();
  assert.equal(second.get(PROJECT).refreshedAt, new Date(clock).toISOString());
  clock += 5000;
  await second.refresh(PROJECT, root, { auto: true });
  assert.equal(refreshes.length, 2, 'the other window just refreshed');
});

test('five unavailable changes do not prevent checking the rest', async t => {
  const root = await temporary(t), asked = [];
  const data = { ...snapshot(), reviews: { done: Array.from({ length: 7 }, (_, i) =>
    record(i + 1, { activity: { me: '2026-10-17 09:00:00' } })) } };
  const queue = new GerritQueue({ file: path.join(root, 'queue.json'), dataDir: root,
    findDashboard: async () => 'dashboard', findGerrit: async () => 'gerrit', discussion: async () => ({}),
    conflicts: async (binary, number) => { asked.push(number); if (number <= 5) throw new Error('inaccessible'); return true; },
    refresh: async (binary, { dataDir }) => {
      const dir = path.join(dataDir, 'users', 'me');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'snapshot.json'), JSON.stringify(data));
    } });
  await queue.refresh(PROJECT, root);
  await queue.checkConflicts(PROJECT, root);
  assert.deepEqual(asked.sort(), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(queue.get(PROJECT).progress.filter(item => item.conflict).length, 2);
  await queue.dispose();
});

test('closing a queue cancels an active refresh before it reads discussions or writes the cache', async t => {
  const root = await temporary(t), file = path.join(root, 'queue.json');
  let active, calls = 0;
  const started = new Promise(resolve => { active = resolve; });
  const queue = new GerritQueue({ file, dataDir: root,
    findDashboard: async () => 'dashboard', findGerrit: async () => 'gerrit', discussion: async () => { calls++; },
    refresh: async (binary, { signal }) => {
      active();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    } });
  const refreshing = queue.refresh(PROJECT, root);
  await started;
  await queue.dispose();
  await refreshing;
  assert.equal(queue.get(PROJECT).refreshing, false);
  assert.equal(calls, 0);
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
});
