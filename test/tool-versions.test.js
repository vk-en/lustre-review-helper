'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { toolVersion } = require('../src/prerequisites');
const { versionProblem, ToolVersions } = require('../src/tool-versions');
const { setup } = require('./review-host');
const { script, until } = require('./helpers');

test('the tools work from 0.7.0 to 0.9.0, and a version that cannot be read blocks nothing', () => {
  const status = version => toolVersion(version).status;
  for (const version of ['0.7.0', '0.7.0_g628c1df', '0.7.8_g628c1df', '0.8.0', '0.8.12', '0.9.0', '0.9.0_g628c1df', undefined]) assert.equal(status(version), 'installed', version);
  for (const version of ['0.2.71', '0.6.9', '0.6.12_g628c1df']) assert.equal(status(version), 'outdated', version);
  for (const version of ['0.9.1', '0.9.1_g628c1df', '0.10.0', '1.0.0']) assert.equal(status(version), 'newer', version);
  assert.deepEqual(toolVersion('0.9.1'), { status: 'newer', installed: false, version: '0.9.1', minimum: '0.7.0', maximum: '0.9.0' });
  assert.equal(versionProblem('gerrit-cli', toolVersion('0.8.0')), undefined);
  assert.equal(versionProblem('gerrit-cli', { status: 'missing' }), undefined);
  assert.equal(versionProblem('gerrit-cli', toolVersion('0.2.45')), 'Update gerrit-cli to 0.7.0 or newer.');
  assert.equal(versionProblem('lreview', toolVersion('0.9.1')), 'lreview 0.9.1 is newer than this extension supports. Update the extension, or install lreview 0.9.0 or older.');
});

test('a tool is asked for its version now and then, not before every call', async () => {
  let clock = 0, found = '0.8.0', asked = [];
  const versions = new ToolVersions({ version: async binary => { asked.push(binary); return found; }, now: () => clock });
  const usable = binary => versions.usable('gerrit-cli', binary);
  assert.deepEqual(await Promise.all([usable('/bin/gerrit'), usable('/bin/gerrit')]), ['/bin/gerrit', '/bin/gerrit']);
  assert.deepEqual(asked, ['/bin/gerrit'], 'calls at the same time share the answer');
  await usable('/other/gerrit');
  assert.deepEqual(asked.splice(0), ['/bin/gerrit', '/other/gerrit']);
  found = '0.9.1';
  await usable('/bin/gerrit');
  assert.deepEqual(asked, []);
  clock += 30000;
  await assert.rejects(usable('/bin/gerrit'), { code: 'version', message: /^gerrit-cli 0\.9\.1 is newer/ });
  // The card looks again at once, and what it finds counts for the calls.
  found = '0.9.0';
  assert.equal(await versions.read('/bin/gerrit', true), '0.9.0');
  assert.equal(await usable('/bin/gerrit'), '/bin/gerrit');
  assert.equal(asked.length, 2);
});

// The whole extension: the tools are replaced under it by ones it does not work with.
test('nothing but its version is asked of a tool the extension does not work with', async t => {
  const { repo, file, posted, activate } = await setup(t);
  const replace = (name, version) => script(repo.directory, name, `const args=process.argv.slice(2).join(' ');
    if(args==='--version')console.log('${name} ${version}');
    else if(args!=='run --help'){require('fs').appendFileSync(${JSON.stringify(file('asked'))},'${name} '+args+'\\n');process.exit(1);}`);
  const asked = () => fs.existsSync(file('asked')) ? fs.readFileSync(file('asked'), 'utf8') : '';
  const gerritDashboardPath = await replace('gerrit-dashboard', '0.9.1');
  const { api, errors, stop, receive, last, review } = await activate(undefined, undefined, { gerritDashboardPath });
  const original = Object.fromEntries(['gerrit', 'lreview'].map(name => [name, fs.readFileSync(file(name), 'utf8')]));
  try {
    assert.equal(last().gerrit.problem, undefined);
    await review([501]);
    await receive({ type: 'section', value: 'gerritPatches' });
    await receive({ type: 'patchesTab', value: 'waiting' });
    await until(() => last().gerritDashboard.status === 'newer');
    assert.match(last().gerritDashboard.problem, /^gerrit-dashboard 0\.9\.1 is newer/);
    await receive({ type: 'refreshQueue' });
    await until(() => last().queue.errorCode === 'version');
    assert.equal(last().queue.error, last().gerritDashboard.problem);
    assert.equal(asked(), '');

    await replace('gerrit', '0.6.9');
    await receive({ type: 'checkGerrit' });
    await until(() => last().gerrit.status === 'outdated');
    assert.deepEqual([last().gerrit.installed, last().gerrit.version, last().gerrit.problem, last().gerrit.message],
      [false, '0.6.9', 'Update gerrit-cli to 0.7.0 or newer.', 'Update gerrit-cli to 0.7.0 or newer.']);
    await receive({ type: 'addGerritPatch', url: 'https://review.whamcloud.com/502/1' });
    assert.deepEqual([last().gerritPatches.error, last().gerritPatches.message], [true, 'Update gerrit-cli to 0.7.0 or newer.']);
    const publish = async () => { await receive({ type: 'publishGerrit', id: last().gerritRun.id }); return last().gerritRun.publication.message; };
    assert.equal(await publish(), 'Gerrit CLI is not connected, so nothing was published. Update gerrit-cli to 0.7.0 or newer.');
    assert.deepEqual([asked(), await posted()], ['', []]);
    fs.writeFileSync(file('gerrit'), original.gerrit);
    await receive({ type: 'checkGerrit' });
    await until(() => last().gerrit.status === 'connected');
    assert.equal(last().gerrit.problem, undefined, 'an update is seen at once');

    await replace('lreview', '0.9.1');
    errors.length = 0;
    await receive({ type: 'selection', repository: last().repositoryId, sha: last().commits[0].sha, checked: true });
    await receive({ type: 'run' });
    const problem = 'lreview 0.9.1 is newer than this extension supports. Update the extension, or install lreview 0.9.0 or older.';
    assert.deepEqual([errors, last().settingsTab, last().busy, last().lreview.status, last().lreview.problem], [[problem], 'utilities', false, 'newer', problem]);
    await assert.rejects(api.startReview({ agent: 'auggie', commits: ['HEAD'], source: 'mcp' }), { message: problem });
    assert.equal(await publish(), problem);
    assert.deepEqual([asked(), await posted()], ['', []]);

    // The review can still be published once the tools are right.
    fs.writeFileSync(file('lreview'), original.lreview);
    await receive({ type: 'connections' });
    await until(() => last().lreview.installed);
    await publish();
    assert.equal((await posted()).length, 1);
  } finally { await stop(); }
});

test('the cards and notices of the panel tell a tool that is too new from one that is too old', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'media', 'review.js'), 'utf8');
  const start = page.indexOf('const installedText ='), end = page.indexOf('function renderGerrit()');
  assert.ok(start > 0 && end > start);
  const { text, tone } = Function('t', `${page.slice(start, end)}\nreturn { text: installedText, tone: installedTone };`)((message, values = {}) => message.replace(/\{(\w+)\}/g, (_, name) => values[name]));
  const card = version => [text(toolVersion(version)), tone(toolVersion(version))];
  assert.deepEqual(card('0.7.8_g628c1df'), ['✓ Installed · 0.7.8_g628c1df', 'connected']);
  assert.deepEqual(card(undefined), ['✓ Installed', 'connected']);
  assert.deepEqual(card('0.6.9'), ['✕ Version 0.6.9 is too old · requires 0.7.0 or newer', 'missing']);
  assert.deepEqual(card('0.9.1'), ['✕ Version 0.9.1 is too new · requires 0.9.0 or older', 'missing']);
});
