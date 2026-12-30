'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { PublicationRegistry, fromRun, readyFromRun, merge, clean } = require('../src/publication-registry');
const { temporary } = require('./helpers');

const run = (id, { posted = true, patchset = 2, updatedAt = '2026-10-16T15:19:25.301Z' } = {}) => ({
  id, signature: '[Lustre Bot]', gerritPatches: [{ id: `gerrit:64086:${patchset}`, number: 64086, patchset, project: 'fs/lustre-release',
    subject: 'LU-1 llite: fix', owner: 'Gerrit Author', branch: 'master', revision: 'a'.repeat(40) }],
  publications: posted ? { [`gerrit:64086:${patchset}`]: { status: 'posted', updatedAt } } : { [`gerrit:64086:${patchset}`]: { status: 'error', updatedAt } },
});

test('registry entries keep one publication per project, change and patchset and refuse unsafe data', () => {
  assert.deepEqual(fromRun(run('11111111-1111-1111-1111-111111111111')), [{ project: 'fs/lustre-release', change: 64086, patchset: 2,
    revision: 'a'.repeat(40), subject: 'LU-1 llite: fix', owner: 'Gerrit Author', branch: 'master', signature: '[Lustre Bot]',
    run: '11111111-1111-1111-1111-111111111111', postedAt: '2026-10-16T15:19:25.301Z' }]);
  assert.deepEqual(fromRun(run('11111111-1111-1111-1111-111111111111', { posted: false })), [], 'only confirmed publications count');
  assert.deepEqual(fromRun({ id: 'x', commits: ['a'.repeat(40)] }), [], 'local reviews are never published');
  for (const bad of [{ project: '../x' }, { project: 'a/../b' }, { change: 0 }, { patchset: 1.5 }, { postedAt: 'soon' }, { project: 'x\ny' }]) {
    assert.equal(clean({ project: 'fs/lustre-release', change: 1, patchset: 1, postedAt: '2026-10-16T00:00:00Z', ...bad }), undefined);
  }
  assert.equal(clean({ project: 'p', change: 1, patchset: 1, postedAt: '2026-10-16T00:00:00Z', revision: 'nope', run: 'nope' }).revision, undefined);
  const older = { project: 'p', change: 1, patchset: 1, postedAt: '2026-10-16T00:00:00Z', signature: '[Old]' };
  const newer = { ...older, postedAt: '2026-10-17T00:00:00Z', signature: '[New]' };
  const other = { ...older, patchset: 2, postedAt: '2026-10-15T00:00:00Z' };
  assert.deepEqual(merge([], [older, newer, other]).map(entry => [entry.patchset, entry.signature]), [[1, '[New]'], [2, '[Old]']]);
  assert.deepEqual(merge(merge([], [newer]), [older]).map(entry => entry.signature), ['[New]'], 'an older copy never replaces a newer one');
});

test('every window shares the registry: history is backfilled from all workspaces and concurrent writes are kept', async t => {
  const root = await temporary(t);
  const storage = path.join(root, 'workspaceStorage'), file = path.join(root, 'global', 'publications.json');
  const extensionId = 'llm-code-and-review-tools.lustre-review';
  const write = async (workspace, value) => {
    const directory = path.join(storage, workspace, extensionId, 'runs', value.id);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'run.json'), JSON.stringify(value));
  };
  await write('a'.repeat(32), run('11111111-1111-1111-1111-111111111111'));
  await write('b'.repeat(32), run('22222222-2222-2222-2222-222222222222', { patchset: 3, updatedAt: '2026-10-17T10:00:00.000Z' }));
  await write('c'.repeat(32), run('33333333-3333-3333-3333-333333333333', { posted: false, patchset: 4 }));
  await fs.mkdir(path.join(storage, 'c'.repeat(32), extensionId, 'runs', '44444444-4444-4444-4444-444444444444'), { recursive: true });
  await fs.writeFile(path.join(storage, 'c'.repeat(32), extensionId, 'runs', '44444444-4444-4444-4444-444444444444', 'run.json'), '{broken');

  const first = new PublicationRegistry({ file, workspaceStorage: storage, extensionId });
  await first.initialize();
  assert.deepEqual(first.forProject('fs/lustre-release').map(entry => entry.patchset), [3, 2], 'newest first, from every workspace');
  assert.equal(first.find('fs/lustre-release', 64086, 2).run, '11111111-1111-1111-1111-111111111111');
  assert.equal(first.find('fs/lustre-release', 64086, 4), undefined);
  assert.equal(first.find('other/project', 64086, 2), undefined, 'entries belong to their Gerrit project');

  const second = new PublicationRegistry({ file });
  assert.equal(await second.refresh(), true, 'another window reads the shared file');
  assert.equal(second.entries.length, 2);
  assert.equal(await second.refresh(), false, 'an unchanged file is not read again');

  const published = (id, patchset) => ({ ...run(id, { patchset, updatedAt: `2026-10-18T0${patchset}:00:00.000Z` }) });
  await Promise.all([first.record(published('55555555-5555-5555-5555-555555555555', 5)), second.record(published('66666666-6666-6666-6666-666666666666', 6))]);
  await first.refresh(); await second.refresh();
  assert.deepEqual(first.entries.map(entry => entry.patchset), [6, 5, 3, 2], 'simultaneous publications from two windows are both kept');
  assert.deepEqual(second.entries, first.entries);
  assert.ok(!(await fs.readdir(path.dirname(file))).some(name => name.endsWith('.lock') || name.endsWith('.tmp')), 'no lock or temporary file is left');
});

test('finished reviews waiting to be published are shared until published, forgotten or gone from disk', async t => {
  const root = await temporary(t);
  const storage = path.join(root, 'workspaceStorage'), file = path.join(root, 'global', 'publications.json');
  const extensionId = 'llm-code-and-review-tools.lustre-review';
  const finished = (id, { patchset = 2, status = 'findings', posted = false, folder = '/work/lustre' } = {}) => ({
    id, status: 'completed', repo: folder, startedAt: '2026-10-18T09:00:00.000Z', finishedAt: '2026-10-18T10:00:00.000Z',
    gerritPatches: [{ id: `gerrit:64086:${patchset}`, number: 64086, patchset, project: 'fs/lustre-release', subject: 'LU-1 llite: fix' }],
    results: [{ target: `gerrit:64086:${patchset}`, sha: 'b'.repeat(40), status }],
    publications: posted ? { [`gerrit:64086:${patchset}`]: { status: 'posted', updatedAt: '2026-10-18T11:00:00.000Z' } } : {},
  });
  const A = '11111111-1111-1111-1111-111111111111', B = '22222222-2222-2222-2222-222222222222', C = '33333333-3333-3333-3333-333333333333';
  assert.deepEqual(readyFromRun(finished(A)), [{ project: 'fs/lustre-release', change: 64086, patchset: 2, subject: 'LU-1 llite: fix',
    run: A, folder: '/work/lustre', completedAt: '2026-10-18T10:00:00.000Z' }]);
  assert.deepEqual(readyFromRun({ ...finished(A), status: 'running' }), [], 'a running review is not ready');
  assert.deepEqual(readyFromRun(finished(A, { status: 'failed' })), [], 'a failed review has nothing to publish');
  assert.deepEqual(readyFromRun(finished(A, { posted: true })), []);

  const first = new PublicationRegistry({ file }), second = new PublicationRegistry({ file });
  await first.record(finished(A));
  await first.record(finished(C, { patchset: 3, folder: 'relative/path' }));
  assert.equal(await second.refresh(), true);
  assert.deepEqual(second.ready('fs/lustre-release', 64086, 2).map(entry => [entry.run, entry.folder]), [[A, '/work/lustre']], 'another window sees it');
  assert.equal(second.ready('fs/lustre-release', 64086, 3)[0].folder, undefined, 'only absolute folders are kept');
  const drafts = finished(A);
  drafts.publications['gerrit:64086:2'] = { status: 'drafted' };
  await first.record(drafts);
  await second.refresh();
  assert.deepEqual(second.ready('fs/lustre-release', 64086, 2), [], 'drafts are no longer ready to send from the extension');
  assert.equal(second.find('fs/lustre-release', 64086, 2), undefined, 'drafts are private');
  assert.equal(second.ready('fs/lustre-release', 64086, 3).length, 1, 'unrelated reviews remain ready');
  await first.record(finished(A));
  await second.record(finished(B, { posted: true }));
  await first.refresh();
  assert.deepEqual(first.ready('fs/lustre-release', 64086, 2), [], 'publishing the patchset anywhere ends its unpublished reviews');
  await first.forget([C]);
  assert.deepEqual(first.ready('fs/lustre-release', 64086, 3), [], 'clearing history forgets them');

  // On activation the unpublished reviews are rebuilt from the runs on disk.
  await first.record(finished(C, { patchset: 4 }));
  const directory = path.join(storage, 'a'.repeat(32), extensionId, 'runs', A);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, 'run.json'), JSON.stringify(finished(A, { patchset: 5 })));
  const restarted = new PublicationRegistry({ file, workspaceStorage: storage, extensionId });
  await restarted.initialize();
  assert.deepEqual(restarted.reviews.map(entry => [entry.run, entry.patchset]), [[A, 5]]);
  assert.equal(restarted.find('fs/lustre-release', 64086, 2).run, B, 'publications are kept');
});

test('only one window can reserve a patchset, even across a restart or an unrelated write', async t => {
  const file = path.join(await temporary(t), 'global', 'publications.json');
  const first = new PublicationRegistry({ file }), second = new PublicationRegistry({ file });
  const a = '11111111-1111-1111-1111-111111111111', b = '22222222-2222-2222-2222-222222222222';
  const [patch] = run(a).gerritPatches;
  const results = await Promise.all([first.reserve(patch), second.reserve(patch)]);
  assert.equal(results.filter(r => r.token).length, 1);
  assert.equal(results.filter(r => r.busy).length, 1);
  const reopened = new PublicationRegistry({ file });
  await reopened.initialize();
  await reopened.record(run(b, { patchset: 3 }));
  assert.deepEqual(await reopened.reserve(patch), { busy: true, uncertain: false });
  await first.record(run(a, { posted: false }), results.find(r => r.token));
  const next = await reopened.reserve(patch);
  assert.ok(next.token, 'a definite failure permits a new attempt');
  await first.record(run(a, { posted: false }), results.find(r => r.token));
  assert.deepEqual(await second.reserve(patch), { busy: true, uncertain: false }, 'a stale release cannot clear the new reservation');
  await reopened.record(run(b), next);
  assert.equal((await second.reserve(patch)).earlier.run, b);
});

test('a damaged registry is kept, stops every send and is rebuilt with its reservations only when asked to', async t => {
  const root = await temporary(t), storage = path.join(root, 'workspaceStorage'), file = path.join(root, 'global', 'publications.json'), extensionId = 'x.y';
  const id = n => `${n}`.repeat(8) + '-1111-1111-1111-111111111111';
  const ready = { ...run(id(1), { patchset: 9 }), status: 'completed', repo: '/work', startedAt: '2026-10-18T09:00:00.000Z', publications: {},
    results: [{ target: 'gerrit:64086:9', sha: 'b'.repeat(40), status: 'clean' }] };
  const patch = patchset => run(id(1), { patchset }).gerritPatches[0];
  const first = new PublicationRegistry({ file });
  await first.initialize();
  assert.ok((await first.reserve(patch(1))).token, 'a new installation without a registry works as before');
  await first.record(run(id(2), { patchset: 2 }));
  await first.record(run(id(3), { patchset: 3 }));
  await first.reserve(patch(4), { run: id(4) });
  await first.settle(patch(5), 'none');
  const whole = await fs.readFile(file, 'utf8');
  // A run of another window, cut off while it sent its review.
  const directory = path.join(storage, 'a'.repeat(32), extensionId, 'runs', id(6));
  await fs.mkdir(directory, { recursive: true });
  const cut = run(id(6), { patchset: 6 });
  cut.publications['gerrit:64086:6'] = { status: 'publishing', updatedAt: '2026-10-18T09:00:00.000Z' };
  await fs.writeFile(path.join(directory, 'run.json'), JSON.stringify(cut));

  for (const damaged of [whole.slice(0, -1), 'not json', '', '[]', '{"publications":{}}']) {
    await fs.writeFile(file, damaged);
    const second = new PublicationRegistry({ file, workspaceStorage: storage, extensionId });
    await assert.rejects(second.initialize([ready]), { damaged: true });
    await assert.rejects(second.reserve(patch(1)), { damaged: true });
    await assert.rejects(second.reserve(patch(9)), { damaged: true });
    await assert.rejects(second.record(run(id(7), { patchset: 7 })), { damaged: true });
    assert.equal(second.damaged, true);
    assert.equal(await fs.readFile(file, 'utf8'), damaged, 'nothing was written over it');
  }

  await fs.writeFile(file, whole.slice(0, -1));
  const open = new PublicationRegistry({ file });
  assert.equal(await open.refresh(), true);
  assert.equal(open.damaged, true, 'a window that only reads it knows too');
  const window = new PublicationRegistry({ file, workspaceStorage: storage, extensionId });
  const copy = await window.restore([ready]);
  assert.match(path.basename(copy), /^publications\.damaged-.*\.json$/);
  assert.equal(await fs.readFile(copy, 'utf8'), whole.slice(0, -1));
  assert.deepEqual(window.entries.map(entry => entry.patchset).sort(), [2, 3]);
  assert.deepEqual(window.ready('fs/lustre-release', 64086, 9).length, 1);
  for (const held of [1, 4, 6]) assert.deepEqual(await window.reserve(patch(held)), { busy: true, uncertain: true }, `PS ${held} may be on Gerrit`);
  assert.ok((await window.reserve(patch(5))).token, 'the user already looked at this one');
  assert.equal(window.damaged, false);
  assert.equal(await window.restore([ready]), undefined, 'an intact registry is left alone');
  // Cut in the middle of a reservation: its patchset stays held.
  await fs.writeFile(file, whole.slice(0, whole.indexOf('"sending"') + 4));
  await window.restore([ready]);
  assert.deepEqual(await window.reserve(patch(1)), { busy: true, uncertain: true });
});

test('a send nobody confirmed holds its patchset across windows until the user says what Gerrit has', async t => {
  const root = await temporary(t), storage = path.join(root, 'workspaceStorage'), file = path.join(root, 'global', 'publications.json'), extensionId = 'x.y';
  const a = '11111111-1111-1111-1111-111111111111', b = '22222222-2222-2222-2222-222222222222', now = Date.now;
  t.after(() => { Date.now = now; });
  const save = async value => {
    const directory = path.join(storage, 'a'.repeat(32), extensionId, 'runs', value.id);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'run.json'), JSON.stringify(value));
  };
  const lost = (id, status = 'unknown') => { const value = run(id); value.publications['gerrit:64086:2'] = { status, updatedAt: new Date().toISOString() }; return value; };
  const first = new PublicationRegistry({ file }), restart = async () => {
    const registry = new PublicationRegistry({ file, workspaceStorage: storage, extensionId });
    await registry.initialize();
    return registry;
  };
  const [patch] = run(a).gerritPatches;
  const reservation = await first.reserve(patch, { run: a });
  await save(lost(a, 'publishing'));
  assert.equal((await restart()).claim(patch).state, 'sending');
  await assert.rejects(first.settle(patch, 'none'), /still be on its way/);
  await save(lost(a));
  await first.record(lost(a), reservation, { uncertain: true });
  let second = await restart();
  assert.deepEqual([second.claim(patch).state, second.claim(patch).run], ['unknown', a]);
  assert.deepEqual(await second.reserve(patch), { busy: true, uncertain: true });

  await second.settle(patch, 'none');
  assert.equal(second.claim(patch), undefined);
  second = await restart();
  assert.equal(second.claim(patch), undefined, 'the run of the other window still says unknown; the answer is newer');
  const again = await second.reserve(patch, { run: b });
  assert.ok(again.token);
  // The window went away in the middle of the send.
  Date.now = () => now() + 6 * 60 * 1000;
  assert.equal(second.claim(patch).state, 'unknown');
  await second.settle(patch, 'posted', { run: b, postedAt: '2026-10-18T10:00:00.000Z' });
  assert.equal((await first.reserve(patch)).earlier.run, b);
  // Without the claim, such as after an update, the run brings it back.
  await fs.unlink(file);
  assert.equal((await restart()).claim(patch).run, a);
});

test('valid JSON with a damaged reservation cannot allow another send', async t => {
  const file = path.join(await temporary(t), 'registry.json'), patch = run('a'.repeat(36)).gerritPatches[0];
  const first = new PublicationRegistry({ file });
  await first.reserve(patch);
  const data = JSON.parse(await fs.readFile(file, 'utf8'));
  const claim = Object.values(data.claims)[0];
  claim.token = claim.token.slice(1);
  await fs.writeFile(file, JSON.stringify(data));
  const other = new PublicationRegistry({ file });
  await assert.rejects(other.reserve(patch), { damaged: true });
  await other.restore([]);
  assert.equal((await other.reserve(patch)).uncertain, true);
});
