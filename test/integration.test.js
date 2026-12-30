'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { ReviewService } = require('../src/service');
const { ClaudeAccounts } = require('../src/claude-accounts');
const { startBridge, bridgeRequest } = require('../src/bridge');
const { repository, script, until } = require('./helpers');

async function testPrompts(repo) {
  const prompts = path.join(repo.directory, 'prompts');
  await fs.mkdir(path.join(prompts, 'subsystem'), { recursive: true });
  // lreview preloads these parts of the full protocol for Codex and Claude.
  for (const name of ['review-core.md', 'gerrit-review.md', 'technical-patterns.md', 'lustre-commit-message.md',
    'lustre-style.md', 'subsystem/build.md', 'subsystem/subsystem.md']) {
    await fs.writeFile(path.join(prompts, name), '# Test protocol\n');
  }
  return prompts;
}

for (const agent of ['codex', 'claude', 'auggie']) for (const lenses of [false, true]) test(`MCP → service → installed lreview → ${agent} ${lenses ? 'lens ' : ''}worker → actual artifacts`, {
  skip: !process.env.LREVIEW_TEST_EXECUTABLE && 'Set LREVIEW_TEST_EXECUTABLE to an installed lreview; no model usage is consumed.',
}, async t => {
  const repo = await repository(t);
  const first = await repo.commit('first\n', 'LU-1: first');
  const second = await repo.commit('second\n', 'LU-2: second');
  await fs.writeFile(path.join(repo.directory, 'file.c'), 'keep my local changes\n');
  const prompts = await testPrompts(repo);
  await script(repo.directory, 'codex-code-mode-host', 'console.log("helper ready");');
  const binary = await script(repo.directory, 'fake-agent', `
    const fs=require('fs'), cp=require('child_process'), path=require('path');
    const agent=${JSON.stringify(agent)}, lenses=${lenses};
    const prompt=process.argv.at(-1)==='-' ? fs.readFileSync(0,'utf8') : process.argv.at(-1);
    const lens=/## Your task\\s+Lens(?:es)?: ([a-z, ]+)/.exec(prompt)?.[1]?.trim().replaceAll(', ','-');
    if(process.argv[2]!==(agent==='codex'?'exec':agent==='claude'?'-p':'--print') || process.env.LREVIEW_VSCODE_WORKER!=='1') process.exit(9);
    if(agent==='codex') {
      if(!process.argv.includes('mcp_servers.lreview_vscode={command="false",enabled=false}')) process.exit(10);
      cp.execFileSync(path.join(path.dirname(process.argv[1]), 'codex-code-mode-host'));
    } else if(agent==='claude' && !process.argv.includes('--disallowedTools=mcp__lreview_vscode__*')) process.exit(11);
    if(agent==='claude' && process.argv.includes('--agents')!==${lenses}) process.exit(12);
    if (agent === 'auggie' && !lens) {
      require('assert/strict').deepEqual(process.argv.slice(2, -1),
        ['--print','--mode','json','--show-cost','--no-session','--model','opus','--thinking','medium']);
    }
    const sha=cp.execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
    const subject=cp.execFileSync('git',['show','-s','--format=%s','HEAD'],{encoding:'utf8'}).trim();
    if (lens) {
      if (!lenses) process.exit(14);
      fs.writeFileSync('review-context/LENS-'+lens+'.json','{}');
      if (agent==='auggie') {
        console.log(JSON.stringify({type:'message_end',message:{role:'assistant',requestId:sha,usage:{totalTokens:7}}}));
        console.log(JSON.stringify({type:'billing',usage_unit:subject.includes('LU-1')?'usd':'credits',total_cost:subject.includes('LU-1')?0.02:2}));
      } else console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:5,output_tokens:2}}));
      return;
    }
    if (agent==='codex' && lenses && !process.argv.includes('resume')) {
      fs.mkdirSync('review-context',{recursive:true});
      fs.writeFileSync('review-context/CHANGES.md','file.c');
      fs.writeFileSync('review-context/PLAN.json',JSON.stringify({runs:[{lenses:['data','build']},{lenses:['semantics']}]}));
      console.log(JSON.stringify({type:'thread.started',thread_id:'aabbccdd-1111-2222-3333-444444444444'}));
      console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:9,output_tokens:1}}));
      return;
    }
    fs.writeFileSync('gerrit-review.json',JSON.stringify({message:'Verified '+sha,comments:{'file.c':[{line:1,message:'Test finding from real worktree'}]}}));
    fs.writeFileSync('review-metadata.json',JSON.stringify({author:'Test Author',sha,subject,'issues-found':1,'issue-severity-score':'low','issue-severity-explanation':'Test'}));
    if (agent === 'auggie') {
      console.log(JSON.stringify({type:'message_end',message:{role:'assistant',requestId:sha,usage:{totalTokens:15}}}));
      const usd = subject.includes('LU-1');
      console.log(JSON.stringify({type:'billing',usage_unit:usd?'usd':'credits',total_cost:usd?0.09:42}));
    } else {
      // A resumed Codex thread reports its cumulative usage, first pass included.
      if (agent==='codex' && lenses) console.log(JSON.stringify({type:'thread.started',thread_id:'aabbccdd-1111-2222-3333-444444444444'}));
      console.log(JSON.stringify({type:'turn.completed',usage:agent==='codex' && lenses ? {input_tokens:19,output_tokens:6} : {input_tokens:10,output_tokens:5}}));
    }
  `);
  const service = new ReviewService({ storage: path.join(repo.directory, 'runs'),
    settings: async () => ({ lreview: process.env.LREVIEW_TEST_EXECUTABLE, [agent]: binary, promptsDir: prompts, jobs: 2, timeout: 60, mode: 'full' }),
    discoverModels: async () => [{ id: agent === 'codex' ? 'gpt-6.1-sol' : 'opus', name: 'Test', isDefault: true, efforts: ['medium'] }] });
  await service.initialize();
  service.setRepositories([repo.directory]);
  const connection = path.join(repo.directory, 'connection.json');
  const bridge = await startBridge(service, connection);
  t.after(async () => { await bridge.dispose(); await service.dispose(); });
  const run = await bridgeRequest(connection, 'start_review', { commits: [first, second], agent, effort: 'medium', lenses });
  const done = await until(async () => {
    const current = await bridgeRequest(connection, 'get_review', { id: run.id, include_log: true });
    return !['running', 'cancelling'].includes(current.status) && current;
  }, 30000);
  assert.equal(done.status, 'completed', done.log + '\n' + done.error);
  assert.deepEqual(done.results.map(r => r.sha), [first, second]);
  if (lenses) assert.ok(done.results.every(r => r.lenses));
  else assert.ok(done.results.every(r => !r.lenses));
  if (lenses && agent === 'codex') {
    assert.equal(done.usage.tokens, 2 * (25 + 7 + 7));
    assert.deepEqual(done.usage.byCommit[first].workers.map(w => w.tokens), [25, 7, 7]);
    assert.deepEqual(done.usage.byCommit[first].workers.slice(1).map(w => w.name), ['data-build', 'semantics']);
  }
  assert.ok(done.results.every(r => r.comments.length === 1 && r.message.includes(r.sha)));
  if (agent === 'auggie') {
    const count = lenses ? done.usage.byCommit[first].workers.length - 1 : 0;
    if (lenses) assert.ok(count > 0);
    assert.equal(done.usage.tokens, 30 + 2 * count * 7);
    assert.equal(done.usage.byCommit[first].costUsd, 0.09 + count * 0.02);
    assert.equal(done.usage.byCommit[second].credits, 42 + count * 2);
    assert.equal(done.usage.byCommit[second].costUsd, null);
  }
  const reports = await service.reportFiles(run.id);
  assert.equal(reports.length, 2);
  const selected = await service.reportFiles(run.id, first);
  assert.equal(selected.length, 1);
  assert.match(await fs.readFile(selected[0], 'utf8'), new RegExp(first));
  await assert.rejects(service.reportFiles(run.id, 'bad-sha'), /Unknown review commit/);
  for (const report of reports) assert.match(await fs.readFile(report, 'utf8'), /Test finding from real worktree/);
  assert.equal(repo.git('rev-parse', 'HEAD'), second);
  assert.equal(await fs.readFile(path.join(repo.directory, 'file.c'), 'utf8'), 'keep my local changes\n');
  assert.equal(repo.git('worktree', 'list', '--porcelain').split('\n').filter(l => l.startsWith('worktree ')).length, 1);
  assert.equal((await bridgeRequest(connection, 'list_reviews', {}))[0].id, run.id);
});

for (const agent of ['auggie', 'codex', 'claude']) test(`installed lreview starts the chosen number of lens reviewers with ${agent}`, {
  skip: !process.env.LREVIEW_TEST_EXECUTABLE && 'Set LREVIEW_TEST_EXECUTABLE to an installed lreview; no model usage is consumed.',
}, async t => {
  let service;
  t.after(() => service?.dispose());
  const repo = await repository(t), prompts = await testPrompts(repo);
  await repo.commit('first\n', 'LU-1: first');
  await repo.commit('second\n', 'LU-2: second');
  const thread = 'aabbccdd-1111-2222-3333-444444444444';
  const binary = await script(repo.directory, 'fake-agent', `
    const cp = require('child_process'), fs = require('fs');
    const prompt = process.argv.at(-1) === '-' ? fs.readFileSync(0, 'utf8') : process.argv.at(-1);
    const lens = /## Your task\\s+Lens(?:es)?: ([a-z, ]+)/.exec(prompt)?.[1]?.trim().replaceAll(', ', '-');
    if (${agent === 'codex'}) console.log(JSON.stringify({ type: 'thread.started', thread_id: '${thread}' }));
    if (lens) fs.writeFileSync('review-context/LENS-' + lens + '.json', '{}');
    else if (${agent === 'codex'} && !process.argv.includes('resume')) {
      // The reviewer plans two; lreview follows it only when the choice is auto.
      fs.mkdirSync('review-context', { recursive: true });
      fs.writeFileSync('review-context/CHANGES.md', 'file.c');
      fs.writeFileSync('review-context/PLAN.json', JSON.stringify({ runs: [{ lenses: ['data', 'build'] }, { lenses: ['semantics'] }] }));
    } else {
      const sha = cp.execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      fs.writeFileSync('review-metadata.json', JSON.stringify({ author: 'Test', sha, subject: 'LU-2: second', 'issues-found': 0, 'issue-severity-score': 'none', 'issue-severity-explanation': 'Test' }));
    }
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 2 } }));
  `);
  let lensPlan;
  service = new ReviewService({ storage: path.join(repo.directory, 'runs'),
    settings: async () => ({ lreview: process.env.LREVIEW_TEST_EXECUTABLE, [agent]: binary, promptsDir: prompts, jobs: 1, timeout: 60, mode: 'full', lensPlan }),
    discoverModels: async () => [{ id: agent === 'codex' ? 'gpt-6.1-sol' : 'opus', name: 'Test', isDefault: true, efforts: ['medium'] }] });
  await service.initialize();
  service.setRepositories([repo.directory]);
  const started = {};
  for (lensPlan of ['auto', 'one', 'all']) {
    const run = await service.start({ commits: ['HEAD'], agent, effort: 'medium', lenses: true });
    await until(() => service.get(run.id).status !== 'running', 30000);
    const done = service.get(run.id);
    assert.equal(done.status, 'completed', `${done.error}\n${done.log}`);
    // lreview names every plan but auto in the label of the result.
    assert.equal(/\/(one|all)$/.exec(done.results[0].lenses)?.[1], lensPlan === 'auto' ? undefined : lensPlan);
    const files = await fs.readdir(path.join(done.directory, 'artifacts'));
    started[lensPlan] = files.filter(name => /\.lens-[a-z-]+\.jsonl$/.test(name)).length;
  }
  // Claude Code starts its lens reviewers itself, as subagents.
  assert.deepEqual(started, { auggie: { auto: 1, one: 1, all: 5 }, codex: { auto: 2, one: 1, all: 5 }, claude: { auto: 0, one: 0, all: 0 } }[agent]);
});

// Installed lreview with Gerrit, gerrit-cli and the agents replaced. Without
// `claude` on PATH it used to find the conflicts and then fail to report them.
for (const [agent, wanted] of [['auggie', 'on'], ['auggie', 'off'], ['auggie', 'signed out'], ['codex', 'on'], ['codex', 'off'], ['codex', 'signed out'], ['codex', 'account'], ['claude', 'account'],
  ['claude', 'on'], ['claude', 'off'], ['codex', 'not needed']]) test(`installed lreview, ${agent} review of a ${wanted === 'not needed' ? 'clean' : 'conflicting'} Gerrit patch, conflicts report ${wanted}`, {
  skip: !process.env.LREVIEW_TEST_EXECUTABLE && 'Set LREVIEW_TEST_EXECUTABLE to an installed lreview.',
}, async t => {
  let service;
  t.after(() => service?.dispose());
  const repo = await repository(t), prompts = await testPrompts(repo);
  await repo.commit('first\n', 'LU-1: first');
  const sha = await repo.commit('second\n', 'LU-2: second');
  const origin = 'https://review.whamcloud.com', project = 'fs/lustre-release';
  repo.git('update-ref', 'refs/changes/01/101/1', sha);
  repo.git('remote', 'add', 'origin', `${origin}/${project}`);
  const tools = path.join(repo.directory, 'tools'), python = path.join(repo.directory, 'python');
  await fs.mkdir(tools); await fs.mkdir(python);
  await fs.writeFile(path.join(python, 'sitecustomize.py'), `
import os
try:
    from gerrit_cli import client
except ImportError:
    client = None
if client:
    os.environ.update(GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0="url.${repo.directory}.insteadOf", GIT_CONFIG_VALUE_0="${origin}/${project}")
    class Rest:
        kwargs = {}
        def get(self, *args, **kwargs):
            return {}
    class Offline(client.GerritCommentsClient):
        def __init__(self, url=None, **kwargs):
            self.url, self.rest = url, Rest()
        def get_change_detail(self, number, *args, **kwargs):
            return {"project": "${project}", "subject": "LU-2: second", "branch": "master", "status": "NEW",
                    "current_revision": "${sha}", "revisions": {"${sha}": {"_number": 1, "ref": "refs/changes/01/101/1"}}}
    client.GerritCommentsClient = Offline
`);
  const calls = path.join(repo.directory, 'claude-calls');
  const gerrit = await script(tools, 'gerrit', `
    if (process.argv[2] !== 'conflicts') process.exit(2);
    console.log(JSON.stringify({ change: 101, patchset: 1, branch: 'master', status: 'ok', silent_only: [], watch: [], errors: [],
      counts: { candidates: 1, tried: 1 }, conflicts: ${JSON.stringify(wanted === 'not needed' ? [] : [{ cn: 202, subject: 'Other change', files: ['file.c'], landing: 'conflict/conflict' }])} }));
  `);
  const reviewer = `
    const cp = require('child_process'), fs = require('fs');
    const sha = cp.execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    fs.writeFileSync('gerrit-review.json', JSON.stringify({ message: 'Verified', comments: { 'file.c': [{ line: 1, message: 'A finding' }] } }));
    fs.writeFileSync('review-metadata.json', JSON.stringify({ author: 'Test', sha, subject: 'LU-2: second', 'issues-found': 1, 'issue-severity-score': 'low', 'issue-severity-explanation': 'Test' }));
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }));
  `;
  // One client reviews as Claude Code and writes the report, as the real one does.
  // The chosen account: its folder reaches every Claude process, and no key of
  // the environment does.
  const folder = path.join(repo.directory, "it's an account", 'config'), seen = path.join(repo.directory, 'claude-environment');
  const accounts = new ClaudeAccounts({ root: path.join(repo.directory, "it's an account"), changed() {} });
  accounts.configDirectory = () => folder;
  const claude = await script(tools, 'claude', `
    require('fs').appendFileSync(${JSON.stringify(seen)}, JSON.stringify([process.env.CLAUDE_CONFIG_DIR || '', process.env.ANTHROPIC_API_KEY || '',
      process.env.ANTHROPIC_BASE_URL || '', process.env.CLAUDE_SOMETHING_NEW || '']) + '\\n');
    if (${JSON.stringify(agent)} === 'claude' && process.env.CLAUDE_CODE_ENABLE_TELEMETRY !== '1') process.exit(21);
    if (process.cwd().includes('kreview_conflicts_')) {
      require('fs').appendFileSync(${JSON.stringify(calls)}, 'report\\n');
      require('child_process').execFileSync('gerrit', ['conflicts', '101']);
      require('fs').writeFileSync('landing-conflicts.md', 'Move the hunk below change 202.');
      console.log(JSON.stringify({ type: 'result', total_cost_usd: 0.07, usage: { input_tokens: 9, output_tokens: 3 } }));
    } else { ${reviewer} }
  `);
  const binary = agent === 'claude' ? claude : await script(tools, agent, reviewer);
  // Neither tool is on PATH; a real claude of this machine must not run either.
  const environment = { ANTHROPIC_API_KEY: 'made-up', ANTHROPIC_BASE_URL: 'https://gateway.invalid', CLAUDE_SOMETHING_NEW: 'x', CLAUDE_CODE_ENABLE_TELEMETRY: '0', PYTHONPATH: python, PATH: (process.env.PATH || '').split(path.delimiter).filter(folder =>
    !['claude', 'gerrit'].some(name => existsSync(path.join(folder, name)))).join(path.delimiter) };
  const before = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  t.after(() => { for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  const account = { id: '0123456789abcdef', name: 'Work', base: accounts.environment('a'), environment: accounts.launcherEnvironment('a') };
  service = new ReviewService({ storage: path.join(repo.directory, 'runs'),
    findConflicts: async patch => ({ number: patch.number, rows: [{ number: 202, kind: 'merge' }] }),
    settings: async () => ({ lreview: process.env.LREVIEW_TEST_EXECUTABLE, promptsDir: prompts, jobs: 1, timeout: 60, mode: 'light',
      conflictReport: wanted !== 'off', gerrit, ...(['on', 'account', 'not needed'].includes(wanted) ? { claude } : {}), ...(wanted === 'account' ? { account } : {}), [agent]: binary }),
    discoverModels: async () => [{ id: agent === 'codex' ? 'gpt-6.1-sol' : 'opus', name: 'Test', isDefault: true, efforts: ['medium'] }] });
  await service.initialize();
  service.setRepositories([repo.directory]);
  const run = await service.start({ agent, effort: 'medium', gerritPatches: [{ number: 101, patchset: 1, project, revision: sha, subject: 'LU-2: second', url: `${origin}/c/${project}/+/101/1` }] });
  await until(() => !['running', 'cancelling'].includes(service.get(run.id).status), 30000);
  const done = service.get(run.id), [result] = done.results;
  assert.equal(done.status, 'completed', `${done.error}\n${done.log}`);
  assert.equal(result.comments[0].message, 'A finding');
  // The conflicts are listed whatever the setting says.
  assert.deepEqual(result.conflicts.data.rows.map(row => row.number), [202]);
  const started = await fs.readFile(calls, 'utf8').catch(() => '');
  const [report] = await service.reportFiles(run.id), text = await fs.readFile(report, 'utf8');
  const environments = [...new Set((await fs.readFile(seen, 'utf8').catch(() => '')).split('\n').filter(Boolean))].map(line => JSON.parse(line));
  if (wanted === 'account') assert.deepEqual(environments, [[folder, '', '', '']]);
  else for (const entry of environments) assert.deepEqual(entry, [process.env.CLAUDE_CONFIG_DIR || '', 'made-up', 'https://gateway.invalid', 'x'], 'the main sign-in runs as before');
  assert.deepEqual([done.account, done.conflictAccount], wanted !== 'account' ? [undefined, undefined] :
    agent === 'claude' ? [{ id: account.id, name: 'Work' }, undefined] : [undefined, { id: account.id, name: 'Work' }]);
  if (['on', 'account'].includes(wanted)) {
    assert.equal(started, 'report\n', 'one Claude session writes the report');
    assert.deepEqual(result.conflictReport, { text: 'Move the hunk below change 202.', costUsd: 0.07 }, done.log);
    assert.match(text, /## Landing conflicts[\s\S]*Move the hunk below change 202\./);
    // The record lreview post reads for the Gerrit message.
    const summary = JSON.parse(await fs.readFile(path.join(done.directory, 'artifacts', 'summary.json'), 'utf8'));
    assert.equal(Object.values(summary)[0].conflicts.status, 'report');
  } else {
    assert.equal(started, '', 'no Claude session without permission or conflicts');
    assert.deepEqual(result.conflictReport, wanted === 'not needed' ? { clean: true } : undefined);
    assert.doesNotMatch(text, /Landing conflicts/);
    assert.equal(/No conflicts report: Claude Code is not connected/.test(done.log), wanted === 'signed out');
  }
});

test('installed lreview keeps four openable reviews when the fifth worker reaches its limit', {
  skip: !process.env.LREVIEW_TEST_EXECUTABLE && 'Set LREVIEW_TEST_EXECUTABLE to an installed lreview.',
}, async t => {
  let service;
  t.after(() => service?.dispose());
  const repo = await repository(t), commits = [];
  for (let i = 1; i <= 5; i++) commits.push(await repo.commit(String(i), 'LU-' + i + ': change'));
  const prompts = await testPrompts(repo);
  const gate = path.join(repo.directory, 'finish');
  const codex = await script(repo.directory, 'review-worker', `
    const fs = require('fs'), cp = require('child_process');
    const sha = cp.execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
    if (sha === ${JSON.stringify(commits[4])}) {
      const start = Date.now();
      setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(gate)}) && Date.now() - start < 20000) return;
        console.log(JSON.stringify({type:'turn.failed',error:{message:'usage limit reached'}}));
        process.exit(1);
      }, 20);
    } else {
      fs.writeFileSync('review-metadata.json',JSON.stringify({sha,subject:'change','issues-found':0}));
      if (sha === ${JSON.stringify(commits[2])}) fs.writeFileSync('gerrit-review.json',
        JSON.stringify({message:'Review '+sha,comments:{'file.c':[{line:1,message:'One finding'}]}}));
      console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:10,output_tokens:5}}));
    }
  `);
  const storage = path.join(repo.directory, 'runs');
  service = new ReviewService({ storage,
    settings: async () => ({lreview:process.env.LREVIEW_TEST_EXECUTABLE,codex,promptsDir:prompts,jobs:2,timeout:60}),
    discoverModels: async () => [{ id:'gpt-6.1-sol', name:'Test' }] });
  await service.initialize();
  service.setRepositories([repo.directory]);
  const { id } = await service.start({ commits, mode: 'light' });
  const { reports } = require('../src/history');
  const { cleanupPlan } = require('../src/history-cleanup');
  const ready = await until(() => {
    const run = service.get(id);
    return (run.status !== 'running' || run.results.length === 4) && run;
  }, 15000);
  assert.equal(ready.status, 'running', ready.log + ready.error);
  assert.deepEqual(reports(ready).map(r => r.status), ['completed','completed','completed','completed','running']);
  assert.equal((await service.reportFiles(id)).length, 4);
  assert.equal(reports(ready)[2].results[0].comments[0].message, 'One finding');
  await service.pendingWrites;
  const reload = async () => {
    const reloaded = new ReviewService({ storage });
    await reloaded.initialize();
    reloaded.setRepositories([repo.directory]);
    return reloaded;
  };
  const interrupted = await reload();
  assert.equal(interrupted.get(id).status, 'interrupted');
  assert.equal((await interrupted.reportFiles(id)).length, 4);
  await fs.writeFile(gate, '');
  await until(() => service.get(id).status !== 'running');
  const done = service.get(id);
  assert.equal(done.status, 'failed');
  assert.deepEqual(done.results.map(r => r.status), ['clean','clean','findings','clean','failed']);
  assert.match(done.results[4].error, /limit/i);
  const drop = cleanupPlan({runs:[done]}).get(id);
  assert.deepEqual([...drop.keys()], [commits[4]]);
  await service.discard(id, [...drop.keys()]);
  const restored = await reload();
  assert.deepEqual(reports(restored.get(id)).map(r => r.status), Array(4).fill('completed'));
  assert.equal((await restored.reportFiles(id)).length, 4);
  await restored.discard(id, commits.slice(0, 3));
  const [last] = reports(restored.get(id));
  assert.equal(last.id, id + ':' + commits[3]);
  assert.equal(last.status, 'completed');
  assert.equal(last.usage.tokens, 15);
  assert.equal((await restored.reportFiles(id)).length, 1);
});
