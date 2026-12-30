'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { packRun, saveRun, loadRun, LIMIT, SPLIT, EARLIER_LIMIT } = require('../src/run-store');
const { ReviewService } = require('../src/service');
const { reports } = require('../src/history');
const { temporary } = require('./helpers');

const sha = index => index.toString(16).padStart(40, '0');
const comment = (index, size) => ({ file: `file${index}.c`, line: index + 1, message: `(defect) ${String(index).repeat(3)} ${'x'.repeat(size)}`, unresolved: true });
const makeRun = (id, count, comments, size) => ({ id, repository: 'repo', repo: '/repo', agent: 'codex', model: 'gpt', mode: 'full', status: 'completed', signature: '[AI review]',
  startedAt: '2026-10-16T10:00:00Z', finishedAt: '2026-10-16T11:00:00Z', commits: Array.from({ length: count }, (_, index) => sha(index)),
  results: Array.from({ length: count }, (_, index) => ({ sha: sha(index), status: 'findings', message: `Assessment ${index}`, duration: 5,
    comments: Array.from({ length: comments }, (_unused, item) => comment(item, size)) })) });
const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const restart = async storage => { const service = new ReviewService({ storage }); await service.initialize(); return service; };
const size = async file => (await fs.stat(file)).size;

test('a batch of any size opens after a restart with every report, on both sides of the reading limit', async t => {
  const storage = await temporary(t), directory = path.join(storage, id), file = path.join(directory, 'run.json');
  const service = new ReviewService({ storage });
  // 200 commits with 42 long comments each, as one file about 17.6 MB.
  for (const [length, split] of [[200, false], [1980, true]]) {
    const run = makeRun(id, 200, 42, length);
    const whole = Buffer.byteLength(JSON.stringify(run, null, 2));
    assert.equal(whole > LIMIT, split);
    await fs.mkdir(directory, { recursive: true });
    await service.persist(run);
    assert.equal(await size(file) < SPLIT, true);
    assert.equal((await fs.readdir(path.join(directory, 'results')).catch(() => [])).length > 0, split);
    const saved = (await restart(storage)).runs.get(id);
    assert.deepEqual(saved, run);
    assert.equal(reports(saved).filter(report => report.status === 'completed' && report.results[0].comments.length === 42).length, 200);
  }
  // A run that got small again is one file.
  const run = makeRun(id, 200, 42, 1980);
  run.commits.length = run.results.length = 2;
  await service.persist(run);
  assert.deepEqual(await fs.readdir(path.join(directory, 'results')), []);
  assert.deepEqual((await restart(storage)).runs.get(id), run);
});

test('a large record of an earlier version is read once and saved in parts; a larger one is named', async t => {
  const storage = await temporary(t), directory = path.join(storage, id), file = path.join(directory, 'run.json'), run = makeRun(id, 40, 50, 9000);
  await fs.mkdir(directory);
  await fs.writeFile(file, JSON.stringify(run));
  assert.ok(await size(file) > LIMIT);
  const service = await restart(storage);
  await service.pendingWrites;
  assert.deepEqual(service.runs.get(id), run);
  assert.ok(await size(file) < SPLIT);
  assert.deepEqual((await restart(storage)).runs.get(id), run);
  const other = path.join(storage, 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
  await fs.mkdir(other);
  await fs.writeFile(path.join(other, 'run.json'), '{}');
  await fs.truncate(path.join(other, 'run.json'), EARLIER_LIMIT + 1);
  const next = await restart(storage);
  assert.deepEqual(next.tooLarge, [path.join(other, 'run.json')]);
  assert.deepEqual([...next.runs.keys()], [id], 'the others open as before');
  assert.equal(await size(path.join(other, 'run.json')), EARLIER_LIMIT + 1, 'and the file stays');
});

test('a saved run stays whole while the next one is written, and only changed parts are written again', async t => {
  const directory = await temporary(t), folder = path.join(directory, 'results'), run = makeRun(id, 10, 50, 20000);
  await saveRun(directory, packRun(run));
  const before = await fs.readdir(folder), times = await Promise.all(before.map(async name => (await fs.stat(path.join(folder, name))).ino));
  const changed = structuredClone(run);
  changed.results[3].comments.pop();
  // The disk fails at the last step.
  await fs.mkdir(path.join(directory, 'run.json.tmp'));
  await assert.rejects(saveRun(directory, packRun(changed)));
  assert.deepEqual((await loadRun(directory)).run, run);
  await fs.rmdir(path.join(directory, 'run.json.tmp'));
  await saveRun(directory, packRun(changed));
  assert.deepEqual((await loadRun(directory)).run, changed);
  const after = await fs.readdir(folder);
  assert.equal(after.length, 10);
  assert.equal(after.filter(name => before.includes(name)).length, 9);
  assert.deepEqual(await Promise.all(after.filter(name => before.includes(name)).map(async name => (await fs.stat(path.join(folder, name))).ino)),
    times.filter((_, index) => after.includes(before[index])));
});

test('findings that cannot be read come from the report again, else the review says so', async t => {
  const storage = await temporary(t), directory = path.join(storage, id), folder = path.join(directory, 'results'), run = makeRun(id, 10, 50, 20000);
  await fs.mkdir(path.join(directory, 'artifacts'), { recursive: true });
  await saveRun(directory, packRun(run));
  const index = JSON.parse(await fs.readFile(path.join(directory, 'run.json'), 'utf8'));
  await fs.unlink(path.join(folder, `${index.results[0].part}.json`));
  await fs.writeFile(path.join(folder, `${index.results[1].part}.json`), '{');
  // Never a file outside the folder of parts.
  index.results[2].part = '../../elsewhere';
  await fs.writeFile(path.join(directory, 'run.json'), JSON.stringify(index));
  await fs.writeFile(path.join(directory, 'artifacts', 'summary.json'), JSON.stringify({ one: { sha: sha(0), local: true, status: 'findings', json: 'one.json' } }));
  await fs.writeFile(path.join(directory, 'artifacts', 'one.json'), JSON.stringify({ message: 'From the report', comments: { 'file0.c': [{ line: 1, message: '(defect) Again' }] } }));
  const { results } = (await restart(storage)).runs.get(id);
  assert.deepEqual([results[0].message, results[0].comments.map(item => item.message)], ['From the report', ['(defect) Again']]);
  for (const result of results.slice(1, 3)) {
    assert.equal(result.status, 'findings', 'not taken for a clean or a failed review');
    assert.match(result.comments[0].message, /cannot be read\. Open its report/);
  }
  assert.deepEqual(results.slice(3), run.results.slice(3));
});
