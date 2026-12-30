'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { temporary, script } = require('./helpers');
const { ORIGIN, configured, gerritEnvironment, removeWorkFolder } = require('../src/gerrit-cli');
const { probe } = require('../src/gerrit');
const { refreshDashboard, readDiscussion } = require('../src/gerrit-queue');
const { readComments } = require('../src/gerrit-comments');
const { readPatch } = require('../src/gerrit-patches');
const { readChange, findChanges, branchConflict, landedSince, readPatchsetFiles, searchChanges } = require('../src/gerrit-links');
const { readConflicts } = require('../src/gerrit-conflicts');

// Every way the extension asks Gerrit; publication has its own test.
const CALLS = {
  check: (binary, cwd) => probe(binary, cwd),
  queue: (binary, cwd) => refreshDashboard(binary, { dataDir: cwd, project: 'fs/lustre-release', cwd }),
  discussion: (binary, cwd) => readDiscussion(binary, 64086, cwd),
  comments: (binary, cwd) => readComments(binary, 64086, cwd),
  patch: (binary, cwd) => readPatch(binary, `${ORIGIN}/64086`, cwd),
  change: (binary, cwd) => readChange(binary, `${ORIGIN}/64086`, cwd),
  changes: (binary, cwd) => findChanges(binary, 'fs/lustre-release', `I${'1'.repeat(40)}`, cwd),
  files: (binary, cwd) => readPatchsetFiles(binary, 64086, 1, 2, cwd),
  statuses: (binary, cwd) => searchChanges(binary, [64086], cwd),
  conflict: (binary, cwd) => branchConflict(binary, 64086, 2, cwd),
  landed: (binary, cwd) => landedSince(binary, 'fs/lustre-release', 0, cwd),
  conflicts: (binary, cwd) => readConflicts(binary, { number: 64086, project: 'fs/lustre-release' }, cwd),
};

const ORIGINAL = { GERRIT_URL: process.env.GERRIT_URL, GERRIT_CLI_ENV_FILE: undefined, HOME: process.env.HOME };
function environment(t, values) {
  const set = entries => { for (const [key, value] of Object.entries(entries)) if (value === undefined) delete process.env[key]; else process.env[key] = value; };
  set(values); t.after(() => set(ORIGINAL));
}

// Notes the server and the configuration each call would use.
const stub = directory => script(directory, 'gerrit', `
  const fs = require('fs'), path = require('path');
  fs.appendFileSync(path.join(__dirname, 'calls'), JSON.stringify({ args: process.argv.slice(2), server: process.env.GERRIT_URL, file: process.env.GERRIT_CLI_ENV_FILE }) + '\\n');
  if (process.argv[2] === 'check') console.log(JSON.stringify({ status: 'connected', message: 'Verified.', authenticated: true }));
  else console.log('{}');`);
const calls = directory => fs.readFile(path.join(directory, 'calls'), 'utf8').then(text => text.trim().split('\n').map(JSON.parse), () => []);

for (const source of ['environment', 'file']) test(`the server from the ${source} decides for the check and every other call alike`, async t => {
  const directory = await temporary(t), binary = await stub(directory), file = path.join(directory, 'gerrit.env');
  const configure = async server => {
    await fs.writeFile(file, `# default\nGERRIT_USER=me\nGERRIT_PASS=secret-pass\n${source === 'file' ? `GERRIT_URL="${server}"\n` : ''}[other]\nGERRIT_URL=https://other.example.invalid\n`);
    environment(t, { GERRIT_CLI_ENV_FILE: file, GERRIT_URL: source === 'environment' ? server : undefined });
  };
  for (const server of ['https://gerrit.example.invalid/', 'http://review.whamcloud.com', 'https://review.whamcloud.com.example.invalid', 'https://me:secret-pass@review.whamcloud.com', 'nonsense']) {
    await configure(server);
    for (const [name, call] of Object.entries(CALLS)) {
      const message = await call(binary, directory).then(value => value?.message, error => error.message);
      assert.match(message, /GERRIT_URL/, `${name}: ${server}`);
      assert.doesNotMatch(message, /secret-pass/);
    }
    assert.equal((await probe(binary, directory)).status, 'unconfigured');
  }
  assert.deepEqual(await calls(directory), [], 'no program was started, so nothing was sent');

  await configure(`${ORIGIN}/`);
  for (const call of Object.values(CALLS)) await call(binary, directory).catch(() => {});
  const made = await calls(directory);
  assert.equal(made.length, Object.keys(CALLS).length);
  // A value of the file stays there: gerrit-cli reads it with the account.
  for (const call of made) assert.deepEqual([call.server, call.file], [source === 'file' ? undefined : `${ORIGIN}/`, file]);
  assert.equal((await probe(binary, directory)).status, 'connected');
});

test('the configuration is found as gerrit-cli finds it, and never left out silently', async t => {
  const directory = await temporary(t), home = path.join(directory, 'home'), standard = path.join(home, '.config', 'gerrit-cli', '.env');
  assert.equal(configured('GERRIT_URL = \'https://a.invalid\'\r\nGERRIT_URL=https://b.invalid', 'GERRIT_URL'), 'https://a.invalid', 'the first value counts');
  assert.equal(configured('[work]\nGERRIT_URL=https://a.invalid\n[ default ]\nGERRIT_URL=https://b.invalid', 'GERRIT_URL'), 'https://b.invalid');
  assert.equal(configured('#GERRIT_URL=https://a.invalid\nMY_GERRIT_URL=https://b.invalid\n[work]\nGERRIT_URL=https://c.invalid', 'GERRIT_URL'), undefined);

  // Without a server gerrit-cli takes the account for review.whamcloud.com.
  assert.equal((await gerritEnvironment(directory, { env: {}, home })).GERRIT_URL, ORIGIN);
  assert.equal((await gerritEnvironment(directory, { env: { GERRIT_URL: '' }, home })).GERRIT_URL, ORIGIN);
  await assert.rejects(gerritEnvironment(directory, { env: { GERRIT_CLI_ENV_FILE: 'gone.env' }, home }), error => error.configuration && error.message.includes('gone.env'));
  await fs.mkdir(path.dirname(standard), { recursive: true });
  await fs.writeFile(standard, `GERRIT_URL=${ORIGIN}\n`);
  await fs.writeFile(path.join(directory, 'own.env'), 'GERRIT_URL=https://own.example.invalid\n');
  await fs.writeFile(path.join(directory, 'drafts.env'), 'GERRIT_CLI_MODE = drafts\n');
  assert.equal((await gerritEnvironment(directory, { env: { GERRIT_CLI_ENV_FILE: 'drafts.env' }, home })).GERRIT_CLI_MODE, 'drafts');
  const found = await gerritEnvironment(directory, { env: { PATH: '/bin' }, home });
  assert.deepEqual(found, { PATH: '/bin', GERRIT_CLI_ENV_FILE: standard, NO_COLOR: '1' });
  await assert.rejects(gerritEnvironment(directory, { env: { GERRIT_CLI_ENV_FILE: 'own.env' }, home }), /own\.example\.invalid/, 'a relative name counts from the repository');
});

test('reading in the background leaves the change a terminal session answers on alone', async t => {
  const repo = await temporary(t), clean = await temporary(t), tools = await temporary(t), last = path.join(repo, '.gerrit-cli', 'last-url.json');
  // gerrit-cli saves the change of `comments` in the folder it runs in.
  const binary = await script(tools, 'gerrit', `
    const fs = require('fs'), path = require('path');
    fs.appendFileSync(path.join(__dirname, 'folders'), process.cwd() + '\\n');
    fs.mkdirSync('.gerrit-cli', { recursive: true });
    fs.writeFileSync(path.join('.gerrit-cli', 'last-url.json'), JSON.stringify({ url: process.argv[3], file: process.env.GERRIT_CLI_ENV_FILE }));
    setTimeout(() => console.log('{"threads":[],"review_messages":[]}'), 100);`);
  environment(t, { HOME: path.join(tools, 'home') });
  await fs.writeFile(path.join(repo, '.env'), `GERRIT_USER=me\n`);
  await fs.mkdir(path.dirname(last));
  await fs.writeFile(last, '71924');
  const reads = Promise.all([readComments(binary, 71925, repo), readDiscussion(binary, 71926, repo)]);
  await fs.writeFile(last, '71927');
  await reads;
  assert.equal(await fs.readFile(last, 'utf8'), '71927', 'a choice made during the calls stays');
  await readComments(binary, 71925, clean);
  assert.deepEqual(await fs.readdir(clean), []);
  const [folder, ...others] = (await fs.readFile(path.join(tools, 'folders'), 'utf8')).trim().split('\n');
  assert.ok(others.every(other => other === folder));
  assert.equal((await fs.stat(folder)).mode & 0o777, 0o700);
  // The configuration beside the repository still counts.
  await readComments(binary, 71925, repo);
  assert.equal(JSON.parse(await fs.readFile(path.join(folder, '.gerrit-cli', 'last-url.json'))).file, path.join(repo, '.env'));
  await fs.rm(folder, { recursive: true });
  await readComments(binary, 71925, repo);
  const next = (await fs.readFile(path.join(tools, 'folders'), 'utf8')).trim().split('\n').at(-1);
  await removeWorkFolder();
  await assert.rejects(fs.stat(next), { code: 'ENOENT' });
});

test('removing a private folder releases its process exit handler', async t => {
  await removeWorkFolder();
  const root = await temporary(t), before = process.listenerCount('exit');
  for (let i = 0; i < 3; i++) {
    await require('../src/gerrit-cli').runGerrit(process.execPath, ['-v'], root);
    await removeWorkFolder();
  }
  assert.equal(process.listenerCount('exit'), before);
});
