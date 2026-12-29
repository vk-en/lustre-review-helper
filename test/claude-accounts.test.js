'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { ClaudeAccounts } = require('../src/claude-accounts');
const { readLimits } = require('../src/claude');
const { temporary, script } = require('./helpers');

// A stand-in for Claude Code that keeps a sign-in per folder, as the real one
// does, and writes down each command with the folder and any overriding keys.
async function setup(t, options = {}) {
  const directory = await temporary(t);
  const main = path.join(directory, 'main'), log = path.join(directory, 'log');
  await fs.mkdir(main);
  const binary = await script(directory, 'claude', `
    const fs=require('fs'),path=require('path'),home=process.env.CLAUDE_CONFIG_DIR||${JSON.stringify(main)},file=path.join(home,'signed-in');
    const command=process.argv.slice(2).join(' ');
    fs.appendFileSync(${JSON.stringify(log)},JSON.stringify([command.startsWith('-p')?'limits':command,home,
      ...Object.keys(process.env).filter(name=>/^(ANTHROPIC|CLAUDE)/i.test(name)&&name!=='CLAUDE_CONFIG_DIR').sort()])+'\\n');
    if(command==='auth status --json') {
      const owner=fs.existsSync(file)&&fs.readFileSync(file,'utf8');
      console.log(JSON.stringify(owner?{loggedIn:true,email:owner+'@example.invalid',orgId:'org-'+owner,orgName:'Private org',subscriptionType:owner==='work'?'team':'pro'}:{loggedIn:false}));
      process.exit(owner?0:1);
    }
    if(command==='auth logout') { if(fs.existsSync(path.join(home,'stuck')))process.exit(1); fs.rmSync(file,{force:true}); process.exit(0); }
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const m=JSON.parse(line),used=fs.readFileSync(file,'utf8')==='work'?20:70;
      console.log(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:m.request_id,
        response:m.request.subtype==='get_usage'?{rate_limits:{five_hour:{utilization:used,resets_at:'2099-01-01T00:00:00Z'}}}:{models:[]}}}));
    });
  `);
  let changes = 0;
  const root = path.join(directory, 'global storage', 'accounts', 'claude');
  const create = () => new ClaudeAccounts({ root, find: async () => binary, readLimits, changed: () => { changes++; }, ...options });
  const accounts = create();
  t.after(() => accounts.dispose());
  return { directory, main, root, accounts, create, changes: () => changes,
    signIn: (id, owner) => fs.writeFile(path.join(id ? accounts.configDirectory(id) : main, 'signed-in'), owner),
    calls: async () => (await fs.readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)) };
}
const until = async check => { for (let i = 0; i < 400; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 10)); } assert.fail('timed out'); };
const mode = async file => ((await fs.stat(file)).mode & 0o777).toString(8);

test('each account signs in, shows its limits and signs out apart from the main sign-in', async t => {
  const { accounts, signIn, main, calls } = await setup(t);
  await signIn(undefined, 'personal');
  const work = await accounts.add('  Work \n account '), spare = await accounts.add('Spare');
  assert.deepEqual(accounts.all().map(entry => [entry.name, entry.status]), [['Work account', 'disconnected'], ['Spare', 'disconnected']]);
  const login = await accounts.loginCommand(work);
  const { CLAUDE_CONFIG_DIR: folder, ...removed } = login.env;
  assert.deepEqual([login.args, folder], [['auth', 'login'], accounts.configDirectory(work)]);
  assert.ok(Object.values(removed).every(value => value === null));
  await signIn(work, 'work');
  await accounts.refreshAll(true);
  await until(() => accounts.all()[0].limits?.snapshot);
  const [first, second] = accounts.all();
  assert.deepEqual([first.status, first.plan, first.sameAsMain, first.sameAs, first.limits.snapshot.windows[0].usedPercent], ['connected', 'team', false, undefined, 20]);
  assert.deepEqual([second.status, second.limits], ['disconnected', undefined]);

  await accounts.logout(work);
  assert.equal(accounts.all()[0].status, 'disconnected');
  assert.equal(await fs.readFile(path.join(main, 'signed-in'), 'utf8'), 'personal', 'the main sign-in stays');
  const signedOut = (await calls()).filter(([command]) => command === 'auth logout').map(([, home]) => home);
  assert.deepEqual(signedOut, [accounts.configDirectory(work)], 'only the account itself is signed out');
  assert.ok(accounts.has(spare));
});

test('only the name is saved, in private folders, and nothing personal leaves the module', async t => {
  const { accounts, signIn, root } = await setup(t);
  const id = await accounts.add('Work');
  await signIn(id, 'work'); await accounts.refreshAll(true);
  const saved = JSON.parse(await fs.readFile(path.join(root, id, 'account.json'), 'utf8'));
  assert.deepEqual(Object.keys(saved).sort(), ['createdAt', 'name']);
  assert.doesNotMatch(JSON.stringify(accounts.all()), /example\.invalid|org-work|Private org|owner|[0-9a-f]{64}/);
  if (process.platform !== 'win32') {
    assert.deepEqual([await mode(path.join(root, id)), await mode(accounts.configDirectory(id)), await mode(path.join(root, id, 'account.json'))], ['700', '700', '600']);
  }
});

test('variables that replace a sign-in, send it elsewhere or share its Keychain entry never reach an account', async t => {
  // The last one stands for a variable that a later Claude Code may add.
  const names = ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CONFIG_DIR_OLD',
    'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'CLAUDE_SOMETHING_NEW'], before = names.map(name => process.env[name]);
  t.after(() => names.forEach((name, i) => { if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i]; }));
  for (const name of names) process.env[name] = 'made-up';
  const { accounts, signIn, calls } = await setup(t);
  const id = await accounts.add('Work');
  await signIn(id, 'work'); await accounts.refreshAll(true);
  await until(() => accounts.all()[0].limits?.snapshot);
  await accounts.remove(id);
  const own = (await calls()).filter(([, home]) => home === accounts.configDirectory(id));
  assert.deepEqual([...new Set(own.map(([command]) => command))].sort(), ['auth logout', 'auth status --json', 'limits']);
  for (const [command, , ...others] of own) assert.deepEqual(others, [], command);
  const terminal = accounts.terminalEnvironment(id), launcher = accounts.launcherEnvironment(id);
  for (const name of names) assert.equal(terminal[name], null, `${name} is removed from the terminal`);
  assert.equal(launcher.CLAUDE_CONFIG_DIR, accounts.configDirectory(id));
  assert.ok(['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_SECURESTORAGE_CONFIG_DIR'].every(name => launcher[name] === null));
  assert.equal(accounts.environment(id).PATH, process.env.PATH);
});

test('the same account signed in twice is noticed', async t => {
  const { accounts, signIn } = await setup(t);
  await signIn(undefined, 'personal');
  const one = await accounts.add('One'), two = await accounts.add('Two');
  await signIn(one, 'personal'); await signIn(two, 'work');
  await accounts.refreshAll(true);
  assert.deepEqual(accounts.all().map(entry => [entry.sameAsMain, entry.sameAs]), [[true, undefined], [false, undefined]]);
  await signIn(one, 'work'); await accounts.refreshAll(true);
  assert.deepEqual(accounts.all().map(entry => [entry.sameAsMain, entry.sameAs]), [[false, 'Two'], [false, 'One']]);
});

test('removing signs out first, and keeps the account when that fails', async t => {
  const { accounts, signIn, root, calls } = await setup(t);
  const id = await accounts.add('Work');
  await signIn(id, 'work');
  await fs.writeFile(path.join(accounts.configDirectory(id), 'stuck'), '');
  await assert.rejects(accounts.remove(id), /could not sign out/);
  assert.deepEqual([accounts.has(id), accounts.all()[0].status], [true, 'connected']);
  await fs.rm(path.join(accounts.configDirectory(id), 'stuck'));
  await accounts.remove(id);
  assert.deepEqual([accounts.all(), await fs.readdir(root)], [[], []]);
  assert.equal((await calls()).filter(([command]) => command === 'auth logout').length, 2);
  // Never signed in: nothing to sign out, still removable.
  await accounts.remove(await accounts.add('Unused'));
  assert.deepEqual(await fs.readdir(root), []);
  for (const wrong of ['..', '', undefined, id]) await assert.rejects(accounts.remove(wrong), /Unknown account/);
});

test('names are checked, and other windows see the same accounts', async t => {
  const { accounts, create, root } = await setup(t);
  await assert.rejects(accounts.add(' \n '), /Enter a name/);
  await assert.rejects(accounts.add({}), /Enter a name/);
  await assert.rejects(accounts.add('x'.repeat(41)), /at most 40 characters/);
  const id = await accounts.add('Work');
  await assert.rejects(accounts.add('work'), /already an account named work/);
  const other = create(); t.after(() => other.dispose());
  await fs.mkdir(path.join(root, 'not-an-account')); await fs.mkdir(path.join(root, '0123456789abcdef'));
  await other.refreshAll();
  assert.deepEqual(other.all().map(entry => [entry.id, entry.name, entry.status]), [[id, 'Work', 'disconnected']]);
  await accounts.remove(id);
  assert.equal(await other.check(id), 'removed');
  assert.equal((await fs.readdir(root)).includes(id), false, 'asking about it does not bring its folder back');
  await other.refreshAll();
  assert.deepEqual(other.all(), []);
});

test('an idle list neither starts Claude Code again nor redraws the page', async t => {
  const { accounts, signIn, calls, changes } = await setup(t);
  const id = await accounts.add('Work');
  await signIn(id, 'work'); await accounts.refreshAll(true);
  await until(() => accounts.all()[0].limits?.snapshot);
  const before = [(await calls()).length, changes()];
  for (let i = 0; i < 5; i++) await accounts.refreshAll();
  assert.deepEqual([(await calls()).length, changes()], before);
});
