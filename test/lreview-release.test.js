'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { findRelease, pinRelease, pinGuide, GUIDES } = require('../scripts/lreview-release');
const { LREVIEW_RELEASE, LREVIEW_URL } = require('../src/prerequisites');

test('the link names an immutable toolkit revision', () => {
  assert.match(LREVIEW_RELEASE, /^(v\d+\.\d+\.\d+|[a-f0-9]{40})$/);
  const route = LREVIEW_RELEASE.startsWith('v') ? 'releases/tag' : 'tree';
  assert.equal(LREVIEW_URL, `https://github.com/lustre-tools/llm_code_and_review_tools/${route}/${LREVIEW_RELEASE}`);
});

test('releasing the extension takes the newest release that holds tools it works with', async () => {
  const github = (tag, tools, assets = [{ name: 'SHA256SUMS' }, { name: 'versions.json', browser_download_url: 'versions' }]) => {
    const asked = [];
    return { asked, read: async url => { asked.push(url); return url === 'versions' ? { release: tag, tools } : { tag_name: tag, assets }; } };
  };
  const newest = github('v0.9.0', { lreview: '0.8.2', 'gerrit-cli': '0.9.0' });
  assert.deepEqual(await findRelease(undefined, newest.read), { tag: 'v0.9.0', lreview: '0.8.2' });
  assert.match(newest.asked[0], /\/releases\/latest$/);
  const chosen = github('v0.7.1', { lreview: '0.7.1' });
  assert.deepEqual(await findRelease('v0.7.1', chosen.read), { tag: 'v0.7.1', lreview: '0.7.1' });
  assert.match(chosen.asked[0], /\/releases\/tags\/v0\.7\.1$/);
  assert.deepEqual(await findRelease(undefined, github('v0.7.0', { lreview: '0.7.0', 'gerrit-cli': '0.7.0', 'gerrit-dashboard': '0.7.0' }).read), { tag: 'v0.7.0', lreview: '0.7.0' });
  await assert.rejects(findRelease(undefined, github('v0.9.1', { lreview: '0.9.1' }).read), /holds lreview 0\.9\.1, but the extension needs 0\.7\.0 to 0\.9\.0\./);
  await assert.rejects(findRelease(undefined, github('v0.9.0', { lreview: '0.9.0', 'gerrit-cli': '0.2.115' }).read), /holds gerrit-cli 0\.2\.115/);
  await assert.rejects(findRelease(undefined, github('v0.9.0', { lreview: '0.9.0', 'gerrit-dashboard': '0.10.0' }).read), /holds gerrit-dashboard 0\.10\.0/);
  // The tag alone looks new enough here.
  await assert.rejects(findRelease(undefined, github('v1.0.1', { lreview: '0.2.71' }).read), /holds lreview 0\.2\.71, but the extension needs/);
  await assert.rejects(findRelease(undefined, github('v0.9.0', {}).read), /does not say which lreview/);
  await assert.rejects(findRelease(undefined, github('v0.9.0', { lreview: '0.9.0' }, []).read), /does not say which lreview/);
  await assert.rejects(findRelease(undefined, github("v1'; evil", { lreview: '0.9.0' }).read), /named no release/);
  for (const wrong of ['main', '', 'v0.9']) await assert.rejects(findRelease(wrong, newest.read), /Not a release of lreview/);
});

test('only the pinned release changes in the source', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'prerequisites.js'), 'utf8');
  const changed = pinRelease(source, 'v9.8.7');
  assert.equal(changed.replace("'v9.8.7'", `'${LREVIEW_RELEASE}'`), source);
  assert.notEqual(changed, source);
  assert.throws(() => pinRelease('nothing here', 'v9.8.7'), /no LREVIEW_RELEASE/);
});

test('a dry run stops on a bad toolkit release before it tests or builds', async t => {
  const { spawnSync, execFileSync } = require('node:child_process');
  const cwd = await require('./helpers').temporary(t);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  for (const name of ['scripts/release.js', 'scripts/lreview-release.js', 'src/prerequisites.js']) {
    fs.mkdirSync(path.join(cwd, path.dirname(name)), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '..', name), path.join(cwd, name));
  }
  fs.writeFileSync(path.join(cwd, 'package.json'), '{"name":"example","version":"1.0.0"}');
  fs.writeFileSync(path.join(cwd, 'CHANGELOG.md'), '## Unreleased\nRelease notes\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--no-gpg-sign', '-m', 'fixture');
  const result = spawnSync(process.execPath, ['scripts/release.js', 'patch', '--dry-run', '--lreview=invalid'], { cwd, encoding:'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Not a release of lreview: invalid/);
  assert.doesNotMatch(result.stderr, /MODULE_NOT_FOUND|The tests failed/);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('tag'), '');
});

test('the guides install the release the extension links to, and a new one follows everywhere', () => {
  assert.deepEqual(GUIDES, ['README.md', 'docs/REFERENCE.md']);
  for (const name of GUIDES) {
    const guide = fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
    // Every command that names a release names this one.
    const named = [...guide.matchAll(/git checkout ([\w.]+)/g)].map(match => match[1]);
    assert.ok(named.length && named.every(tag => tag === LREVIEW_RELEASE), `${name}: ${named}`);
    assert.doesNotMatch(guide, /git clone https:[^\n]*llm_code_and_review_tools/, `${name} installs no other version`);
    const changed = pinGuide(guide, 'v9.8.7');
    assert.ok(!changed.includes(LREVIEW_RELEASE));
    assert.equal(changed.replaceAll('v9.8.7', LREVIEW_RELEASE), guide, 'nothing else changes');
  }
  assert.throws(() => pinGuide('nothing here', 'v9.8.7'), /does not install lreview/);
});
