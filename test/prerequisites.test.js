'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { lreviewStatus, lensPlanOption, cliVersion, gitVersion, gitStatus } = require('../src/prerequisites');
const { temporary, script } = require('./helpers');

test('lreview version probes run only --version and tolerate old, missing and stalled clients', async t => {
  const directory = await temporary(t);
  const cli = await script(directory, 'lreview with spaces', `
    if(process.argv.slice(2).join(' ')!=='--version') process.exit(9);
    console.log('lreview 0.2.7');
  `);
  assert.equal(await cliVersion(cli), '0.2.7');
  const old = await script(directory, 'old', 'console.log("unrecognized argument --version"); process.exit(2);');
  assert.equal(await cliVersion(old), undefined);
  assert.equal(await cliVersion(directory + '/missing'), undefined);
  const stalled = await script(directory, 'stalled', 'setInterval(()=>{},1000);');
  assert.equal(await cliVersion(stalled, {timeout:50}), undefined);
});

test('agent version probes return only versions, tolerate unsupported output and honor cancellation', async t => {
  const directory = await temporary(t);
  for (const [name, output, expected] of [
    ['codex', 'codex-cli 0.162.0-alpha.17.2', '0.162.0-alpha.17.2'],
    ['claude', '2.1.301 (Claude Code)', '2.1.301'],
    ['auggie', '0.36.0 (commit 7c61e5bb)', '0.36.0'],
    ['auggie', '1.2.2\ncommit: 6f24c7b3\nbuilt:  2026-11-17T04:30:33Z', '1.2.2'],
    ['gerrit', 'gerrit 0.2.24', '0.2.24'],
    ['lreview', 'lreview 0.7.1_g628c1df', '0.7.1_g628c1df'],
    ['invalid', 'account secret 1.2.3', undefined],
  ]) {
    const binary = await script(directory, name, `if(process.argv[2]!=='--version')process.exit(1);console.log(${JSON.stringify(output)});`);
    assert.equal(await cliVersion(binary), expected);
  }
  const stalled = await script(directory, 'waiting-agent', 'setInterval(()=>{},1000);');
  const controller = new AbortController();
  const pending = cliVersion(stalled, {signal:controller.signal});
  controller.abort();
  assert.equal(await pending, undefined);
});

test('lreview needs 0.7.1, by its package version, and an unreadable version is not called old', async () => {
  const status = async found => (await lreviewStatus('/bin/lreview', { version: async () => found })).status;
  for (const version of ['0.7.1', '0.7.1_g628c1df', '0.10.0', '1.0.0']) assert.equal(await status(version), 'installed', version);
  for (const version of ['0.2.71', '0.6.9', '0.6.12_g628c1df', '0.7.0', '0.7.0_g628c1df']) assert.equal(await status(version), 'outdated', version);
  assert.deepEqual(await lreviewStatus('/bin/lreview', { version: async () => '0.2.71' }),
    { status: 'outdated', installed: false, version: '0.2.71', minimum: '0.7.1', path: '/bin/lreview' });
  assert.equal(await status(undefined), 'installed');
});

test('the number of lens reviewers can be chosen when lreview has the option, whatever its version says', async t => {
  const directory = await temporary(t);
  const lreview = (name, version, help) => script(directory, name, `
    const args = process.argv.slice(2).join(' ');
    if (args === '--version') console.log('lreview ${version}');
    else if (args === 'run --help') { ${help} }
    else process.exit(9);`);
  // A shallow clone with the option and the 0.7.0 release without it name the same version.
  const current = await lreview('current', '0.7.0_g628c1df', "console.log('[--lenses | --no-lenses] [--lens-plan {auto,one,all}]');");
  const before = await lreview('before', '0.7.0', "console.log('[--lenses | --no-lenses] [--lens-model MODEL]');");
  const silent = await lreview('silent', '0.7.1_g628c1df', 'process.exit(2);');
  assert.equal((await lreviewStatus(current)).lensPlan, true);
  assert.equal((await lreviewStatus(before)).lensPlan, false);
  const unknown = await lreviewStatus(silent);
  assert.ok(unknown.installed && !('lensPlan' in unknown), 'an unreadable help is not proof that the option is missing');
  const stalled = await script(directory, 'stalled', 'setInterval(()=>{},1000);');
  assert.equal(await lensPlanOption(stalled, { timeout: 50 }), undefined);
});

test('Git status reports the version, PATH location and the 2.24 minimum', async t => {
  const directory = await temporary(t);
  for (const [output, expected] of [['git version 2.39.5 (Apple Git-154)', '2.39.5'], ['git version 2.24', '2.24'], ['not git 1.2.3', undefined]]) {
    const binary = await script(directory, 'git-probe', `if(process.argv[2]!=='--version')process.exit(1);console.log(${JSON.stringify(output)});`);
    assert.equal(await gitVersion({ binary }), expected);
  }
  await script(directory, 'git', 'console.log("git version 2.20.1")');
  assert.deepEqual(await gitStatus({ version: async () => '2.20.1', pathEnv: directory }),
    { status: 'outdated', installed: false, version: '2.20.1', minimum: '2.24', path: `${directory}/git` });
  assert.equal((await gitStatus({ version: async () => '2.24.0', pathEnv: directory })).status, 'installed');
  assert.equal((await gitStatus({ version: async () => '3.0', pathEnv: directory })).installed, true);
  assert.deepEqual(await gitStatus({ version: async () => undefined, pathEnv: '' }), { status: 'missing', installed: false, minimum: '2.24', path: undefined });
});
