'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { until } = require('./helpers');
const { setup } = require('./review-host');

// The lists of Gerrit patches as a refresh saved them: changes and their patchsets.
async function lists({ PROJECT, file }, rows) {
  const at = new Date().toISOString(), waiting = Object.entries(rows).map(([number, ps]) => ({ number: Number(number), ps, kind: 'waiting', ci: 'passed', subject: `LU-${number} change`, owner: 'Someone', branch: 'master' }));
  await fs.mkdir(path.dirname(file('global/x')), { recursive: true });
  await fs.writeFile(file('global/gerrit-reviews.json'), JSON.stringify({ version: 1, projects: { [PROJECT]: { refreshedAt: at, account: 'Me', waiting, progress: [] } } }));
}
const targets = (api, id) => { const run = api.getReview(id); return [...(run.localCommits || run.commits.filter(key => !key.startsWith('gerrit:'))), ...(run.gerritPatches || []).map(patch => `${patch.number}/${patch.patchset}`)]; };
const items = last => last().gerritPatches.items.map(item => `${item.number}/${item.patchset}`);
const row = (last, number) => last().queue.waiting.find(item => item.number === number);

test('a change ticked right before Review starts is part of the review, or the review does not start', async t => {
  const context = await setup(t), { head, world, activate } = context;
  await lists(context, { 501: 1, 502: 1 });
  await world({ infoDelay: 500, unknown: 502 });
  const { api, errors, stop, receive, last } = await activate();
  try {
    await receive({ type: 'selection', repository: last().repositoryId, sha: head, checked: true });
    const ticked = receive({ type: 'queueSelect', number: 501, ps: 1, checked: true });
    await receive({ type: 'run' });
    await ticked;
    const { id } = last().statsRun;
    assert.deepEqual(targets(api, id), [head, '501/1']);
    await until(() => api.getReview(id).status === 'completed' && !last().busy);
    assert.deepEqual([last().selected, items(last)], [0, []], 'the review took both');

    await receive({ type: 'selection', repository: last().repositoryId, sha: head, checked: true });
    await receive({ type: 'queueSelect', number: 501, ps: 1, checked: true });
    const failing = receive({ type: 'queueSelect', number: 502, ps: 1, checked: true });
    await receive({ type: 'run' });
    await failing;
    assert.match(errors.splice(0).join(), /^Change #502: Patch not found/);
    assert.equal(last().statsRun?.id === id || last().statsRun === undefined, true, 'no review of the rest');
    assert.deepEqual([last().selected, items(last), last().busy], [1, ['501/1'], false], 'the rest stays chosen');
  } finally { await stop(); }
});

test('ticking a patchset never reviews a newer one', async t => {
  const context = await setup(t), { head, world, activate } = context;
  await lists(context, { 501: 1 });
  await world({ ps: { 501: 2 } });
  const { api, errors, stop, receive, last, share } = await activate();
  try {
    await receive({ type: 'selection', repository: last().repositoryId, sha: head, checked: false });
    await receive({ type: 'queueSelect', number: 501, ps: 1, checked: true });
    assert.deepEqual(items(last), []);
    assert.match(last().gerritPatches.message, /^Change #501: PS 2 is current now, not PS 1\./);
    // The list shows it in the meantime; a click made on the old row does not count for it.
    await lists(context, { 501: 2 });
    share(); await until(() => row(last, 501).ps === 2);
    await receive({ type: 'queueSelect', number: 501, ps: 1, checked: true });
    assert.match(errors.splice(0).join(), /has PS 2 now/);
    assert.deepEqual(items(last), []);
    await receive({ type: 'queueSelect', number: 501, ps: 2, checked: true });
    assert.deepEqual([items(last), row(last, 501).selected], [['501/2'], true]);

    await lists(context, { 501: 3 });
    share(); await until(() => row(last, 501).ps === 3);
    assert.deepEqual([items(last), row(last, 501).selected], [[], false]);
    assert.match(last().gerritPatches.message, /PS 3 was uploaded/);
    await world({ ps: { 501: 3 } });
    await receive({ type: 'queueSelect', number: 501, ps: 3, checked: true });
    await receive({ type: 'run' });
    const { id } = last().statsRun;
    assert.deepEqual(targets(api, id), ['501/3']);
    await until(() => api.getReview(id).status === 'completed');
    assert.deepEqual(errors, []);
  } finally { await stop(); }
});

test('the review of an agent leaves what the user prepares in the panel', async t => {
  const context = await setup(t), { head, saved, activate } = context;
  await lists(context, { 501: 1 });
  const { api, errors, stop, receive, last } = await activate();
  try {
    const { repositoryId } = last(), key = `selected:${repositoryId}`;
    await receive({ type: 'selection', repository: repositoryId, sha: head, checked: true });
    await receive({ type: 'queueSelect', number: 501, ps: 1, checked: true });
    const { id } = await api.startReview({ repository: repositoryId, commits: [head], agent: 'auggie', source: 'mcp' });
    await until(() => api.getReview(id).status === 'completed' && !last().busy);
    await until(() => last().history.some(entry => entry.runId === id));
    assert.deepEqual([last().selected, items(last), Array.from(saved.get(key))], [1, ['501/1'], [head]]);
    await receive({ type: 'run' });
    const own = last().statsRun.id;
    assert.notEqual(own, id);
    await until(() => api.getReview(own).status === 'completed' && !last().busy);
    await until(() => !saved.get(key).length);
    assert.deepEqual([last().selected, items(last)], [0, []]);
    assert.deepEqual(errors, []);
  } finally { await stop(); }
});

test('a saved review that is too large to open is named once, with its file', async t => {
  const { file, activate } = await setup(t), run = file('storage/runs/cccccccc-cccc-cccc-cccc-cccccccccccc/run.json'), told = [];
  await fs.mkdir(path.dirname(run), { recursive: true });
  await fs.writeFile(run, '{}');
  await fs.truncate(run, 65 * 1024 * 1024);
  for (let time = 0; time < 2; time++) {
    const host = await activate(undefined, message => { told.push(message); });
    assert.ok(host.log.some(line => line.includes(run)));
    await host.stop();
  }
  assert.equal(told.length, 1);
  assert.ok(told[0].startsWith('Some saved reviews are too large to open') && told[0].includes(run));
});
