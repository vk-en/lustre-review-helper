'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { findReviews, reviewDetails } = require('../src/review-lookup');
const { repository } = require('./helpers');

test('agents see which agent wrote a result, also when it was not the chosen one', async () => {
  const run = { id: 'run', status: 'completed', startedAt: '2026-10-16T10:00:00Z', agent: 'codex', model: 'gpt', modelName: 'GPT', effort: 'high', lenses: true, account: { name: 'Team' }, commits: [] };
  const details = result => reviewDetails({ reportFiles: async () => [] }, run, { status: 'completed', results: [{ sha: 'a'.repeat(40), status: 'clean', ...result }] });
  const facts = ({ agent, model, effort, lenses, account, fallback_from: from }) => ({ agent, model, effort, lenses, account, from });
  assert.deepEqual(facts(await details({})), { agent: 'codex', model: 'GPT', effort: 'high', lenses: true, account: 'Team', from: undefined }, 'saved before lreview named the agent');
  assert.deepEqual(facts(await details({ agent: 'codex', model: 'gpt-resolved', effort: 'high', lenses: 'codex: locking' })),
    { agent: 'codex', model: 'GPT', effort: 'high', lenses: true, account: 'Team', from: undefined });
  assert.deepEqual(facts(await details({ agent: 'claude', model: 'claude-sonnet-5-6', lenses: null })),
    { agent: 'claude', model: 'claude-sonnet-5-6', effort: 'default', lenses: undefined, account: undefined, from: 'codex' });
});

const lookup = (repo, runs) => ({ runs: new Map(runs.map(run => [run.id, run])), repository: () => ({ id: 'repo', path: repo.directory }) });
const saved = (id, day, results, rest = {}) => ({ id, repository: 'repo', status: 'completed', startedAt: `2026-10-${day}T10:00:00Z`, agent: 'codex', model: 'gpt', mode: 'full',
  commits: results.map(result => result.target || result.sha), results: results.map(result => ({ status: 'findings', message: id, comments: [], ...result })), ...rest });

test('a port with the same Change-Id never takes the place of the review of a commit itself', async t => {
  const repo = await repository(t), change = `LU-5 fix\n\nChange-Id: I${'5'.repeat(40)}`, project = 'fs/lustre-release';
  repo.git('remote', 'add', 'origin', `https://review.whamcloud.com/${project}`);
  const base = await repo.commit('one\n', 'LU-1 base'), tree = repo.git('rev-parse', `${base}^{tree}`);
  const commit = (parent, message) => repo.git('commit-tree', tree, '-p', parent, '-m', message);
  const left = commit(base, 'LU-6 left'), right = commit(base, 'LU-7 right');
  repo.git('update-ref', 'refs/remotes/origin/left', left); repo.git('update-ref', 'refs/remotes/origin/right', right);
  const onLeft = commit(left, change), onRight = commit(right, change), amended = commit(left, `LU-5 fix, amended\n\nChange-Id: I${'5'.repeat(40)}`);
  const found = async (runs, sha, limit) => (await findReviews(lookup(repo, runs), { commits: [sha], limit })).commits[0].reviews.map(review => [review.review, review.match]);
  for (const [first, second] of [['16', '17'], ['17', '16']]) {
    const runs = [saved('for-left', first, [{ sha: onLeft }]), saved('for-right', second, [{ sha: onRight }])];
    assert.deepEqual(await found(runs, onLeft, 1), [['for-left', 'same commit']]);
    assert.deepEqual(await found(runs, onRight, 1), [['for-right', 'same commit']]);
    assert.deepEqual(await found(runs, onRight, 5), [['for-right', 'same commit']], 'the other branch is known, so its review is left out');
    assert.deepEqual(await found(runs, amended, 5), [['for-left', 'earlier version']]);
    assert.deepEqual(await found([runs[1]], amended, 5), []);
  }
  // The same with a Gerrit patch, which knows its branch and project.
  const patch = (branch, name = project) => saved('patch', '18', [{ sha: onLeft, target: 'gerrit:5:1' }], { gerritPatches: [{ id: 'gerrit:5:1', number: 5, patchset: 1, project: name, branch }] });
  assert.deepEqual(await found([patch('left')], amended), [['patch', 'earlier version']]);
  assert.deepEqual(await found([patch('right')], amended), []);
  assert.deepEqual(await found([patch('left', 'ex/lustre-release')], amended), []);

  // Both branches hold the starting point: nothing says which one a commit is for.
  const shared = commit(base, change), rebased = commit(base, `LU-5 fix, again\n\nChange-Id: I${'5'.repeat(40)}`);
  const unsure = saved('unsure', '19', [{ sha: shared }]);
  assert.deepEqual(await found([unsure], rebased), [['unsure', 'same Change-Id']]);
  assert.deepEqual(await found([unsure, saved('older', '16', [{ sha: onLeft }])], amended, 1), [['older', 'earlier version']], 'a certain match goes before a newer uncertain one');
  // Unless the reviews saved it when they started.
  const landsOn = branch => ({ landsOn: { [shared]: { project, branch } } }), own = saved('own', '18', [{ sha: rebased, status: 'clean' }], { landsOn: { [rebased]: { project, branch: 'left' } } });
  assert.deepEqual(await found([{ ...unsure, ...landsOn('left') }, own], rebased), [['own', 'same commit'], ['unsure', 'earlier version']]);
  assert.deepEqual(await found([{ ...unsure, ...landsOn('right') }, own], rebased), [['own', 'same commit']]);
});

test('a local commit and a Gerrit patch with the same SHA keep their own state', async t => {
  const repo = await repository(t), sha = await repo.commit('one\n', 'LU-1 one'), key = 'gerrit:7:2';
  const stateOf = async (run, target) => ({ of: `${run.id} ${target}` });
  const results = [{ sha }, { sha, target: key }];
  for (const order of [results, [...results].reverse()]) {
    const service = lookup(repo, [saved('both', '16', order, { gerritPatches: [{ id: key, number: 7, patchset: 2, project: 'fs/lustre-release' }] })]);
    const [patch] = (await findReviews(service, { change: '7' }, { stateOf })).reviews;
    assert.deepEqual([patch.gerrit.change, patch.gerrit_state.of], [7, `both ${key}`]);
    const both = (await findReviews(service, { commits: [sha] }, { stateOf })).commits[0].reviews;
    assert.deepEqual(both.map(review => review.gerrit?.change).sort(), [7, undefined], 'the local review is there too');
    assert.equal(both[0].gerrit_state.of, `both ${both[0].gerrit ? key : sha}`);
  }
  const failing = lookup(repo, [saved('one', '16', [{ sha }])]);
  assert.equal('gerrit_state' in (await findReviews(failing, { commits: [sha] }, { stateOf: async () => { throw new Error('offline'); } })).commits[0].reviews[0], false);
});

test('agents find the review of a commit, of its amended version and of the local series', async t => {
  const repo = await repository(t);
  const base = await repo.commit('base\n', 'LU-1 base: landed');
  repo.git('remote', 'add', 'origin', 'https://review.whamcloud.com/fs/lustre-release');
  repo.git('update-ref', 'refs/remotes/origin/main', base);
  await fs.writeFile(path.join(repo.directory, 'file.c'), 'first try\n');
  repo.git('commit', '-qam', `LU-2 llite: fix readahead\n\nChange-Id: I${'2'.repeat(40)}`);
  const reviewed = repo.git('rev-parse', 'HEAD');
  await fs.writeFile(path.join(repo.directory, 'file.c'), 'fixed\n');
  repo.git('commit', '-q', '--amend', '-am', `LU-2 llite: fix readahead\n\nChange-Id: I${'2'.repeat(40)}`);
  const amended = repo.git('rev-parse', 'HEAD');
  const finding = { file: 'file.c', line: 1, message: '(defect) Check the window size.' };
  const runs = new Map([['11111111-1111-1111-1111-111111111111', { id: '11111111-1111-1111-1111-111111111111', repository: 'repo', status: 'completed',
    startedAt: '2026-10-16T10:00:00Z', agent: 'claude', model: 'opus', modelName: 'Opus', effort: 'high', mode: 'full', commits: [reviewed],
    results: [{ sha: reviewed, subject: 'LU-2 llite: fix readahead', status: 'findings', message: 'One defect.', comments: [finding] }] }]]);
  const service = { runs, repository: id => { if (id && id !== 'repo') throw new Error('Unknown repository.'); return { id: 'repo', path: repo.directory }; } };

  const series = await findReviews(service);
  assert.equal(series.base, 'origin/main');
  assert.deepEqual(series.commits.map(item => [item.commit, item.subject, item.change_id]), [[amended, 'LU-2 llite: fix readahead', `I${'2'.repeat(40)}`]],
    'without commits, the local patch on the branch is looked up');
  const [earlier] = series.commits[0].reviews;
  assert.equal(earlier.match, 'earlier version', 'the amended commit finds the review of its earlier version by Change-Id');
  assert.equal(earlier.reviewed_commit, reviewed);
  assert.deepEqual(earlier.findings, [finding]);
  assert.equal(earlier.assessment, 'One defect.');

  runs.set('22222222-2222-2222-2222-222222222222', { id: '22222222-2222-2222-2222-222222222222', repository: 'repo', status: 'completed',
    startedAt: '2026-10-17T10:00:00Z', agent: 'codex', model: 'gpt', effort: undefined, mode: 'full', commits: [amended], since: reviewed,
    results: [{ sha: amended, subject: 'LU-2 llite: fix readahead', status: 'clean', message: 'Fixed.', comments: [] }] });
  const both = (await findReviews(service, { commits: ['HEAD'] })).commits[0].reviews;
  assert.deepEqual(both.map(review => [review.match, review.status, 'findings' in review]), [['same commit', 'clean', true], ['earlier version', 'findings', false]],
    'newest first; only the newest carries its findings');
  assert.equal(both[0].since, reviewed);
  assert.equal((await findReviews(service, { commits: ['HEAD'], limit: 1 })).commits[0].reviews.length, 1);
  assert.deepEqual((await findReviews(service, { subject: 'READAHEAD' })).reviews.map(review => review.review),
    ['22222222-2222-2222-2222-222222222222', '11111111-1111-1111-1111-111111111111']);
  assert.deepEqual((await findReviews(service, { commits: [base] })).commits[0].reviews, [], 'an unreviewed commit has no reviews');
  // A Gerrit change, by number or URL, also when an agent gives it as the subject.
  const patchRun = '33333333-3333-3333-3333-333333333333';
  runs.set(patchRun, { id: patchRun, repository: 'repo', status: 'completed', startedAt: '2026-10-18T10:00:00Z', agent: 'auggie', model: 'gpt', mode: 'full',
    commits: ['gerrit:66889:8'], gerritPatches: [{ id: 'gerrit:66889:8', number: 66889, patchset: 8, project: 'ex/lustre-release' }],
    results: [{ sha: 'c'.repeat(40), target: 'gerrit:66889:8', subject: 'LU-19712 utils: pin_info', status: 'findings', message: 'One.', comments: [finding] }] });
  for (const change of ['66889', 'https://review.whamcloud.com/c/ex/lustre-release/+/66889/8',
    'https://review.whamcloud.com/ex/lustre-release/+/66889/8']) {
    const found = await findReviews(service, { change });
    assert.equal(found.change, 66889);
    assert.deepEqual(found.reviews.map(review => [review.review, review.match, review.gerrit.change, review.findings.length]), [[patchRun, 'change', 66889, 1]]);
  }
  assert.equal((await findReviews(service, { subject: '66889' })).change, 66889, 'a change number given as the subject finds the change');
  assert.deepEqual((await findReviews(service, { change: '12345' })).reviews, []);
  await assert.rejects(findReviews(service, { change: 'EX-1' }), /Gerrit change number/);
  await assert.rejects(findReviews(service, { commits: ['nosuchref'] }), error => {
    assert.match(error.message, /^Unknown commit: nosuchref\. /);
    assert.doesNotMatch(error.message, /fatal|rev-parse/, 'git\'s own message is not passed on');
    return true;
  });
  await assert.rejects(findReviews(service, { repository: 'other' }), /Unknown repository/);
  repo.git('update-ref', '-d', 'refs/remotes/origin/main');
  const plain = await findReviews(service);
  assert.equal(plain.base, undefined);
  assert.deepEqual(plain.commits.map(item => item.commit), [amended], 'without a remote base, HEAD alone');

  service.reportFiles = async (id, sha) => sha === amended ? ['/runs/report.md'] : [];
  const details = await reviewDetails(service, runs.get('22222222-2222-2222-2222-222222222222'),
    { id: '22222222-2222-2222-2222-222222222222', reportSha: amended, status: 'completed', results: runs.get('22222222-2222-2222-2222-222222222222').results }, { tab: 'local' });
  assert.deepEqual([details.match, details.reviewed_commit, details.report_files, details.tab, details.assessment], ['selected', amended, ['/runs/report.md'], 'local', 'Fixed.']);
});
