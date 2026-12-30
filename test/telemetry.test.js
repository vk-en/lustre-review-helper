'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { LiveUsage, JsonlReader } = require('../src/telemetry');
const { codexEstimate } = require('../src/pricing');
const { temporary } = require('./helpers');
const line = event => JSON.stringify(event) + '\n';

test('JSONL reader preserves split Unicode records and does not count rereads', async t => {
  const root = await temporary(t), file = path.join(root, 'log');
  const events = [], reader = new JsonlReader(e => events.push(e));
  const data = Buffer.from(line({type:'test',text:'Проверка'}));
  const split = data.indexOf(Buffer.from('П')) + 1;
  await fs.writeFile(file, data.subarray(0, split));
  await reader.read(file); assert.equal(events.length, 0);
  await fs.appendFile(file, data.subarray(split));
  await reader.read(file); await reader.read(file);
  assert.deepEqual(events, [{type:'test',text:'Проверка'}]);
});

test('Claude live usage deduplicates messages and aggregates parallel workers with known cost only', async t => {
  const root = await temporary(t), dir = path.join(root, 'artifacts'); await fs.mkdir(dir);
  const usage = new LiveUsage({directory:root, agent:'claude', commits:['one','two'],startedAt:new Date().toISOString()});
  const event = output => ({type:'assistant',message:{id:'msg-1',usage:{input_tokens:10,cache_creation_input_tokens:5,cache_read_input_tokens:100,output_tokens:output}}});
  await fs.writeFile(path.join(dir,'one.log'), line(event(1)) + line(event(8)));
  let live = await usage.poll();
  assert.equal(live.tokens,123); assert.equal(live.tokensPartial,true); assert.equal(live.costUsd,null);
  assert.ok(live.lastActivityAt);
  await fs.writeFile(path.join(dir,'two.log'), line(event(8)));
  live=await usage.poll(); assert.equal(live.tokens,246); assert.equal(live.tokensPartial,false);
  await fs.appendFile(path.join(dir,'one.log'), line({type:'result',usage:{input_tokens:200,output_tokens:30},total_cost_usd:0.1}));
  live=await usage.poll(); assert.equal(live.tokens,353);assert.equal(live.costUsd,0.1);assert.equal(live.costPartial,true);
  await fs.writeFile(path.join(dir,'summary.json'),JSON.stringify({a:{sha:'one',local:true,log:'one.log',tokens:250,cost_usd:0.12},
    b:{sha:'two',local:true,log:'two.log',tokens:150,cost_usd:0}}));
  live=await usage.poll(); assert.equal(live.tokens,400);assert.equal(live.costUsd,0.12);assert.equal(live.costPartial,false);assert.equal(live.completed,2);
  assert.equal(live.byCommit.one.tokens, 250);
  assert.equal(live.byCommit.two.tokens, 150);
  assert.equal(live.byCommit.one.costUsd, .12);
  assert.equal(live.byCommit.two.costUsd, 0);
  assert.equal((await usage.poll()).tokens,400);
});

test('Codex live usage reads only the matching thread and does not double count cached tokens', async t => {
  const root = await temporary(t), dir=path.join(root,'artifacts');await fs.mkdir(dir);
  const startedAt=new Date().toISOString(), thread='12345678-1234-1234-1234-123456789012';
  const home=path.join(root,'codex'), sessions=path.join(home,'sessions',startedAt.slice(0,10).replaceAll('-','/'));
  await fs.mkdir(sessions,{recursive:true});
  const event = (input, output) => ({type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{input_tokens:input,cached_input_tokens:input-10,output_tokens:output,reasoning_output_tokens:output}}}});
  const file=path.join(sessions,`rollout-today-${thread}.jsonl`);
  await fs.writeFile(file,line(event(100,20)));
  await fs.writeFile(path.join(sessions,'unrelated.jsonl'),line(event(10000,2000)));
  await fs.writeFile(path.join(dir,'worker.log'),line({type:'thread.started',thread_id:thread}));
  const usage=new LiveUsage({directory:root,agent:'codex',commits:['one'],startedAt},{codexHome:home});
  let live=await usage.poll();assert.equal(live.tokens,120);assert.equal(live.costUsd,null);
  await fs.appendFile(file,line(event(200,30)));live=await usage.poll();assert.equal(live.tokens,230);
  await fs.appendFile(path.join(dir,'worker.log'),line({type:'turn.completed',usage:{input_tokens:300,output_tokens:40}}));
  assert.equal((await usage.poll()).tokens,340);
});

test('Augment credits remain credits and absent usage remains unknown', async t => {
  const root=await temporary(t),dir=path.join(root,'artifacts');await fs.mkdir(dir);
  const usage=new LiveUsage({directory:root,agent:'auggie',commits:['one'],startedAt:new Date().toISOString()});
  assert.equal((await usage.poll()).tokens,null);
  await fs.writeFile(path.join(dir,'one.log'),line({type:'result',billing:{usage_unit:'credits',total_cost:12}}));
  const live=await usage.poll();assert.equal(live.tokens,null);assert.equal(live.credits,12);assert.equal(live.costUsd,null);
});

test('Auggie print-mode usage counts completed requests once and reads final billing without a session', async t => {
  const root = await temporary(t), dir = path.join(root, 'artifacts');
  await fs.mkdir(dir);
  const usage = new LiveUsage({directory: root, agent: 'auggie', commits: ['one', 'two']});
  const file = path.join(dir, 'one.log'), second = path.join(dir, 'two.log');
  const message = {role:'assistant', requestId:'r1', usage:{input:10,output:2,cacheRead:8,cacheWrite:1,totalTokens:21},
    billingMetadata:{transaction_id:'bill1',usage_unit:2,cost_usd:'0.08'}};
  const end = m => line({type:'message_end', message:m});
  await fs.writeFile(file, end(message) + end(message) + line({type:'turn_end', message}) +
    line({type:'agent_end', messages:[message]}) + end({...message, role:'toolResult', requestId:'tool'}));
  const credit = {role:'assistant', timestamp:100, usage:{input:5,output:1,cacheRead:3,cacheWrite:1},
    billingMetadata:{transaction_id:'bill2',usage_unit:1,credits_consumed:8}};
  await fs.writeFile(second, end(credit));
  let live = await usage.poll();
  assert.equal(live.tokens, 31); assert.equal(live.costUsd, 0.08); assert.equal(live.credits, 8);
  assert.equal(live.tokensPartial, false);
  await fs.appendFile(second, end({role:'assistant',timestamp:101}));
  assert.equal((await usage.poll()).tokensPartial, true);
  await fs.appendFile(file, line({type:'billing',usage_unit:'usd',total_cost:0.09,sub_agent_cost:0.01}));
  // A big closing snapshot can span multiple reader buffers before the bill.
  await fs.appendFile(second, line({type:'agent_end',data:'x'.repeat(9 * 1024 * 1024)}) +
    line({type:'billing',usage_unit:'credits',total_cost:42,sub_agent_cost:0}));
  await fs.writeFile(path.join(dir,'summary.json'), JSON.stringify({
    a:{sha:'one',local:true,log:'one.log',cost_usd:0.09}, b:{sha:'two',local:true,log:'two.log'},
  }));
  live = await usage.poll({final:true});
  assert.equal(live.tokens,31); assert.equal(live.costUsd,0.09); assert.equal(live.credits,42);
  assert.equal(live.byCommit.one.tokens,21); assert.equal(live.byCommit.one.tokensPartial,true);
  assert.equal(live.byCommit.two.costUsd,null); assert.equal(live.byCommit.two.credits,42);
  assert.equal(live.costPartial,false);
});

test('Augment follows only the worker session, updates before completion and keeps totals through compaction', async t => {
  const root = await temporary(t), dir = path.join(root, 'artifacts'), home = path.join(root, 'augment');
  await fs.mkdir(dir); await fs.mkdir(path.join(home, 'sessions'), {recursive:true});
  const id = '11111111-1111-1111-1111-111111111111';
  const file = path.join(home, 'sessions', id + '.json');
  const entry = (id, output, cost) => ({ exchange: {request_id:id,response_nodes:[
    {type:10,token_usage:{input_tokens:10,cache_read_input_tokens:80,cache_creation_input_tokens:5,output_tokens:output}},
    {type:9,billing_metadata:{transaction_id:id,usage_unit:2,cost_usd:String(cost)}}
  ]}});
  let savedAt = Date.now();
  const save = async (entries, extra = {}) => {
    await fs.writeFile(file, JSON.stringify({sessionId:id,chatHistory:entries, ...extra}));
    // Explicit distinct mtime also exercises the cheap unchanged-file check.
    const time = new Date(savedAt += 1000);
    await fs.utimes(file,time,time);
  };
  await save([entry('r1',5,.2)]);
  await fs.writeFile(path.join(home,'sessions','unrelated.json'),JSON.stringify({chatHistory:[entry('wrong',99999,100)]}));
  const usage = new LiveUsage({directory:root,agent:'auggie',commits:['one'],startedAt:new Date().toISOString()}, {augmentHome:home});
  await fs.writeFile(path.join(dir,'one.log'), "2026-10-15 23:13:38.329 [info] 'SessionManager': Session saved: " + id + '\n');
  let live = await usage.poll(); assert.equal(live.tokens,100); assert.equal(live.costUsd,.2);
  assert.equal((await usage.poll()).costUsd,.2);
  await save([entry('r1',5,.2),entry('r2',15,.3)]);
  live=await usage.poll();assert.equal(live.tokens,210);assert.equal(live.costUsd,.5);
  await save([entry('r2',15,.3)], {subAgentCostUsd:.1});
  live=await usage.poll();assert.equal(live.tokens,210);assert.equal(live.costUsd,.6);assert.equal(live.tokensPartial,true);
  await fs.appendFile(path.join(dir,'one.log'),line({type:'result',billing:{usage_unit:'usd',total_cost:.75}}));
  live=await usage.poll();assert.equal(live.costUsd,.75,'final client billing is authoritative');
});

test('limits are account snapshots, never summed across parallel Claude workers', async t => {
  const root = await temporary(t), dir = path.join(root,'artifacts');await fs.mkdir(dir);
  const usage = new LiveUsage({directory:root,agent:'claude',commits:['one','two'],startedAt:new Date().toISOString()});
  const event = percent => ({type:'rate_limit_event',rate_limit_info:{unifiedWindows:{
    five_hour:{utilization:percent,resetsAt:2000000000},seven_day:{utilization:.4,resetsAt:2000010000}
  }}});
  await fs.writeFile(path.join(dir,'one.log'),line(event(.1)));
  await fs.writeFile(path.join(dir,'two.log'),line(event(.2)));
  await fs.utimes(path.join(dir,'two.log'),new Date(Date.now()+1000),new Date(Date.now()+1000));
  const live=await usage.poll();
  assert.deepEqual(live.limits.windows.map(w=>w.usedPercent),[20,40]);
});

test('the Codex price table follows the published rates, and every mention names the day they were checked', async () => {
  // Short context: input, cached input, output. Then above 272K input tokens.
  const published = {
    'gpt-6.3-astra': [8, .4, 40, 16, .8, 60], 'gpt-6.2-astra': [8, .4, 40, 16, .8, 60], 'gpt-6-astra': [10, 1, 50, 20, 2, 75],
    'gpt-6.2-sol': [2, .1, 10, 4, .2, 15], 'gpt-6.1-sol': [2, .1, 10, 4, .2, 15], 'gpt-6-sol': [2, .2, 10, 4, .4, 15],
    'gpt-6.1-terra': [1, .05, 5, 2, .1, 7.5],
    'gpt-6-luna': [.1, .01, .5, .2, .02, .75], 'gpt-5.6-luna': [.2, .02, 1.2, .4, .04, 1.8],
  };
  const million = [{input_tokens:1e6,output_tokens:0}, {input_tokens:1e6,cached_input_tokens:1e6,output_tokens:0}, {input_tokens:0,output_tokens:1e6}];
  for (const [model, rates] of Object.entries(published)) {
    const measured = [false, true].flatMap(longContext => million.map(usage => codexEstimate(model, usage, { longContext })));
    measured.forEach((value, i) => assert.ok(Math.abs(value - rates[i]) < 1e-9, `${model} rate ${i}: ${value}, published ${rates[i]}`));
  }
  assert.equal(codexEstimate('gpt-unknown', million[0]), null);
  const read = file => fs.readFile(path.join(__dirname, '..', file), 'utf8');
  const [date] = /(?<=checked )\d{4}-\d\d-\d\d/.exec(await read('src/pricing.js'));
  assert.ok((await read('media/review.js')).includes(`date: '${date}'`));
  assert.match(await read('docs/REFERENCE.md'), new RegExp(`checked\\s+${date}`));
});

test('Codex estimates per-request cost with caching and long context, ignoring duplicate snapshots', async t => {
  const root = await temporary(t), dir=path.join(root,'artifacts');await fs.mkdir(dir);
  const home=path.join(root,'codex'), startedAt=new Date().toISOString(), id='22222222-2222-2222-2222-222222222222';
  const sessions=path.join(home,'sessions',startedAt.slice(0,10).replaceAll('-','/'));await fs.mkdir(sessions,{recursive:true});
  const event=(input,cache,output,lastInput)=>({type:'event_msg',timestamp:startedAt,payload:{type:'token_count',
    info:{total_token_usage:{input_tokens:input,cached_input_tokens:cache,output_tokens:output},last_token_usage:{input_tokens:lastInput}},
    rate_limits:{primary:{used_percent:35,window_minutes:10080,resets_at:2000000000},secondary:null}}});
  const file=path.join(sessions,`rollout-${id}.jsonl`);
  await fs.writeFile(file,line(event(1000,800,100,1000)));
  await fs.writeFile(path.join(dir,'one.log'),line({type:'thread.started',thread_id:id}));
  const usage=new LiveUsage({directory:root,agent:'codex',model:'gpt-6.1-sol',commits:['one'],startedAt},{codexHome:home});
  let live=await usage.poll();assert.equal(live.costUsd,null);assert.equal(live.estimatedCostUsd,.00148);
  assert.equal(live.limits.windows[0].minutes,10080,'do not assume primary means five-hour');
  await fs.appendFile(file,line(event(1000,800,100,1000)) + line(event(301000,200800,1100,300000)));
  live=await usage.poll();assert.ok(Math.abs(live.estimatedCostUsd-.45648)<1e-8);
  assert.equal((await usage.poll()).estimatedCostUsd,live.estimatedCostUsd);
  await fs.writeFile(path.join(dir,'summary.json'),JSON.stringify({one:{sha:'one',local:true,log:'one.log'}}));
  const final = await usage.poll();
  assert.equal(final.byCommit.one.estimatedCostUsd, final.estimatedCostUsd);
  assert.equal(final.byCommit.one.tokens, final.tokens);
});

test('live Auggie lenses map to each target before the main log, count activity and use the inclusive summary only once', async t => {
  const root = await temporary(t), dir = path.join(root, 'artifacts');
  await fs.mkdir(dir);
  const sha = 'a'.repeat(40), remote = 'gerrit:66891:10';
  const run = { directory: root, agent: 'auggie', commits: [sha, remote],
    gerritPatches: [{id:remote, number:66891, patchset:10}], startedAt: new Date().toISOString() };
  const usage = new LiveUsage(run);
  const local = 'kreview-' + sha + '_aaaaaaa-20261229-131052.177';
  const write = (name, count, usd) => fs.writeFile(path.join(dir, name),
    line({type:'message_end',message:{role:'assistant',requestId:'same',usage:{totalTokens:count}}}) +
    (usd == null ? '' : line({type:'billing',usage_unit:'usd',total_cost:usd})));
  await write(local + '.lens-lifecycle-data.jsonl', 12, 0.12);
  await write(local + '.lens-semantics.jsonl', 20);
  await write('kreview-66891_ps10-20261229-131052.178.lens-build.jsonl', 10, 0.1);
  await write(local + '.prompt.jsonl', 1000, 100);
  await write(local.replace('kreview-', 'conflicts-') + '.log', 1000, 100);
  const now = new Date(Math.floor(Date.now() / 1000) * 1000 + 5000);
  await fs.utimes(path.join(dir, local + '.lens-semantics.jsonl'), now, now);
  let live = await usage.poll();
  assert.equal(live.completed, 0);
  assert.equal(live.lastActivityAt, now.toISOString());
  assert.equal(live.byCommit[sha].tokens, 32);
  assert.equal(live.byCommit[sha].costPartial, true);
  assert.equal(live.byCommit[remote].tokens, 10);
  assert.equal(live.tokens, 42);
  assert.deepEqual(live.byCommit[sha].workers.map(w => w.state), ['queued', 'completed', 'running']);
  await fs.appendFile(path.join(dir, local + '.lens-semantics.jsonl'), line({type:'billing',usage_unit:'usd',total_cost:0.2}));
  await write(local + '.log', 33, 0.33);
  live = await usage.poll();
  assert.equal(live.byCommit[sha].costUsd, 0.65);
  assert.equal(live.byCommit[sha].tokens, 65);
  await fs.writeFile(path.join(dir,'summary.json'),JSON.stringify({
    local:{sha,local:true,log:local+'.log',status:'clean',cost_usd:0.65,tokens:null}
  }));
  live = await usage.poll();
  assert.equal(live.byCommit[sha].tokens, 65);
  assert.equal(live.byCommit[sha].costUsd, 0.65);
  assert.equal(live.byCommit[sha].costPartial, false);
  assert.equal(live.costUsd, 0.75);
  assert.equal(live.completed, 1);
  await fs.writeFile(path.join(dir,'summary.json'),JSON.stringify({
    local:{sha,local:true,log:local+'.log',status:'timeout',tokens:33}
  }));
  live = await usage.poll();
  assert.equal(live.byCommit[sha].tokens, 65, 'main-only timeout count must not hide lens usage');
  assert.equal(live.byCommit[sha].tokensPartial, true);
});

test('resumed Codex turns share one cumulative rollout and a first pass renamed to .log is counted once', async t => {
  const root = await temporary(t), dir = path.join(root, 'artifacts'), startedAt = new Date().toISOString();
  const sha = 'b'.repeat(40), thread_id = '33333333-3333-3333-3333-333333333333';
  const sessions = path.join(root, 'sessions', startedAt.slice(0,10).replaceAll('-','/'));
  await fs.mkdir(dir); await fs.mkdir(sessions,{recursive:true});
  const base = path.join(dir,'kreview-HEAD_bbbbbbb-20261229-121212.1');
  const first = base + '.before-lenses.jsonl', log = base + '.log';
  const start = line({type:'thread.started',thread_id});
  const complete = input_tokens => line({type:'turn.completed', usage:{input_tokens,output_tokens:0}});
  const file = path.join(sessions, 'rollout-' + thread_id + '.jsonl');
  const snapshot = input_tokens => line({type:'event_msg',payload:{type:'token_count',
    info:{total_token_usage:{input_tokens,output_tokens:0}}}});
  await fs.writeFile(first, start + complete(1000));
  await fs.writeFile(file, snapshot(1000));
  const usage = new LiveUsage({directory:root,agent:'codex',model:'gpt-6.1-sol',commits:[sha],startedAt},{codexHome:root});
  assert.equal((await usage.poll()).tokens, 1000);
  await fs.writeFile(base+'.lens-data.jsonl', complete(2000));
  await fs.writeFile(log, start);
  await fs.appendFile(file,snapshot(4000));
  let live = await usage.poll();
  assert.equal(live.tokens, 6000);
  assert.equal(live.estimatedCostUsd, 0.012);
  // Codex reports the whole thread again when a resumed turn completes.
  await fs.appendFile(log, complete(4000));
  live = await usage.poll({final:true});
  assert.equal(live.tokens, 6000);
  assert.equal(live.estimatedCostUsd, 0.012);
  assert.equal(live.costPartial, false);
  await fs.writeFile(path.join(dir,'summary.json'),JSON.stringify({
    local:{sha,local:true,log:path.basename(log),status:'clean',tokens:1000+2000+4000}
  }));
  live = await usage.poll({final:true});
  assert.equal(live.tokens, 6000, 'the lreview total repeats the first pass');
  assert.equal(live.tokensPartial, false);
  assert.deepEqual(live.byCommit[sha].workers.map(w => w.tokens), [4000, 2000]);
  const noSession = new LiveUsage({directory:root,agent:'codex',model:'gpt-6.1-sol',commits:[sha],startedAt},{codexHome:path.join(root,'none')});
  live = await noSession.poll({final:true});
  assert.equal(live.tokens, 6000, 'the resumed turn alone covers the thread');
  assert.equal(live.estimatedCostUsd, 0.012);
  await fs.unlink(path.join(dir,'summary.json'));
  await fs.rename(first,log);
  await fs.unlink(base+'.lens-data.jsonl');
  assert.equal((await usage.poll()).tokens, 1000, 'a skipped pause leaves a single reviewer log');
});

test('Claude native Agent events show subagent usage without assigning the parent bill to each lens', async t => {
  const root = await temporary(t), dir = path.join(root, 'artifacts');
  await fs.mkdir(dir);
  const file = path.join(dir, 'one.log');
  const usage = new LiveUsage({directory:root,agent:'claude',commits:['one'],lenses:true});
  const child = output_tokens => line({type:'assistant',parent_tool_use_id:'agent1',
    message:{id:'child',usage:{input_tokens:50,output_tokens}}});
  await fs.writeFile(file,line({type:'assistant',message:{id:'main',usage:{input_tokens:100},content:[
    {type:'tool_use',name:'Agent',id:'agent1',input:{subagent_type:'lens',prompt:'Lenses: concurrency, data\nFocus: private prompt'}},
  ]}}) + child(1) + child(5));
  let live = await usage.poll();
  assert.equal(live.tokens,155);
  assert.equal(live.byCommit.one.workers[0].state,'waiting');
  assert.equal(live.byCommit.one.workers[1].name,'concurrency-data');
  assert.equal(live.byCommit.one.workers[1].tokens,55);
  assert.doesNotMatch(JSON.stringify(live),/private prompt/);
  // Progress events and the tool result give the size of the last reply only,
  // and Claude does not stream that reply.
  await fs.appendFile(file,line({type:'system',subtype:'task_notification',tool_use_id:'agent1',status:'completed',usage:{total_tokens:70}}) +
    line({type:'user',tool_use_result:{totalTokens:70,usage:{input_tokens:60,output_tokens:10}},
      message:{content:[{type:'tool_result',tool_use_id:'agent1'}]}}));
  live = await usage.poll();
  assert.equal(live.tokens,225);
  assert.equal(live.byCommit.one.workers[1].tokens,125);
  // result.usage leaves out the subagents; modelUsage and the cost do not.
  const result = extra => line({type:'result',usage:{input_tokens:100,output_tokens:20},total_cost_usd:1.75,...extra});
  await fs.appendFile(file,result({modelUsage:{opus:{inputTokens:200,outputTokens:50},haiku:{inputTokens:5,cacheReadInputTokens:2}}}));
  live = await usage.poll({final:true});
  assert.equal(live.tokens,257);
  assert.equal(live.tokensPartial,false);
  assert.equal(live.costUsd,1.75);
  assert.deepEqual(live.byCommit.one.workers.map(w => [w.tokens,w.tokensPartial]),[[120,false],[125,true]]);
  assert.equal(live.byCommit.one.workers[1].state,'completed');
  assert.equal(live.byCommit.one.workers[1].costUsd ?? null,null);
});

test('a partial manifest cannot hide a failed reviewer or a failed external lens', async t => {
  const { reviewUsage } = require('../src/review-workers');
  const run = { agent: 'auggie', commits: ['one'] }, log = 'one.log', target = 'one';
  const reviewer = { log, tokens: 30, costUsd: 0.5 };
  const lens = { log, lens: 'data', tokens: 100, costUsd: 0.2, outcome: 'completed' };
  const usage = reviewUsage(run, [reviewer, lens], [{ log, target, status: 'failed', cost_usd: 0.2 }]);
  assert.equal(usage.costUsd, 0.7);
  assert.equal(usage.costPartial, true);
  const partial = reviewUsage({ ...run, agent: 'codex' },
    [{ log, tokens: 30 }, { log, lens: 'data', outcome: 'failed', session: { sessionTokens: 100 } }],
    [{ log, target, status: 'clean', tokens: 30 }]);
  assert.equal(partial.tokens, 130);
  assert.equal(partial.tokensPartial, true);
});

test('Codex uses the model announced for the lenses when no rollout is available', async t => {
  const { BatchProgress } = require('../src/progress');
  const directory = await temporary(t), dir = path.join(directory, 'artifacts');
  const run = { directory, agent: 'codex', model: 'gpt-6.1-sol', commits: ['one'] };
  new BatchProgress(run).feed('  lenses:    on, gpt-6-astra, medium, plan auto, run by lreview\n');
  await fs.mkdir(dir);
  const event = line({ type: 'turn.completed', usage: { input_tokens: 100000, output_tokens: 0 } });
  for (const name of ['one.log', 'one.lens-data.jsonl']) await fs.writeFile(path.join(dir,name), event);
  const live = await new LiveUsage(run).poll({ final:true });
  assert.deepEqual(live.byCommit.one.workers.map(w => w.estimatedCostUsd), [0.2, 1]);
});

// The events Claude Code 2.1.358 writes when the server fails a subagent.
test('a Claude lens cut off halfway is failed, although its answer is not marked as an error', async t => {
  const root = await temporary(t), dir = path.join(root, 'artifacts');
  await fs.mkdir(dir);
  const file = path.join(dir, 'one.log');
  const usage = new LiveUsage({directory:root,agent:'claude',commits:['one'],lenses:true});
  const states = async options => (await usage.poll(options)).byCommit.one.workers.slice(1).map(worker => worker.state);
  const names = ['data', 'semantics', 'build', 'lifecycle'];
  await fs.writeFile(file, line({type:'assistant',message:{id:'main',usage:{input_tokens:100},
    content:names.map(name => ({type:'tool_use',name:'Agent',id:name,input:{subagent_type:'lens',prompt:`Lenses: ${name}`}}))}}));
  assert.deepEqual(await states(), ['running','running','running','running']);
  const notified = (id, status) => line({type:'system',subtype:'task_notification',tool_use_id:id,status});
  const answer = (id, block, result) => line({type:'user',tool_use_result:result,message:{content:[{type:'tool_result',tool_use_id:id,...block}]}});
  const partial = [{type:'text',text:'Agent terminated early due to an API error: API Error: 500 Internal server error.\n\nEverything below is PARTIAL output'}];
  await fs.appendFile(file, notified('data','completed') + answer('data',{},{status:'completed'}) +
    notified('semantics','failed') + answer('semantics',{content:partial},{status:'completed',totalTokens:15}) +
    notified('build','failed') + answer('build',{is_error:true},'Error: No assistant messages found') +
    answer('lifecycle',{},{status:'async_launched'}));
  assert.deepEqual(await states(), ['completed','failed','failed','running'], 'an answer to a start in the background is no result');
  await fs.appendFile(file, notified('lifecycle','failed') + line({type:'result',total_cost_usd:1}));
  assert.deepEqual(await states({final:true}), ['completed','failed','failed','failed'], 'the review itself went on');
});

test('a stalled attempt contributes once alongside the retry and its lenses', async t => {
  const directory = await temporary(t), dir = path.join(directory, 'artifacts');
  await fs.mkdir(dir);
  const usage = new LiveUsage({ directory, commits: ['one'], agent: 'auggie' });
  const request = (requestId, totalTokens, cost) => line({ type: 'message_end', message: {
    role: 'assistant', requestId, usage: { totalTokens },
    billingMetadata: { transaction_id: requestId, usage_unit: 2, cost_usd: String(cost) },
  } });
  const log = path.join(dir,'one.log');
  await fs.writeFile(log, request('original', 300, 0.30));
  assert.equal((await usage.poll()).tokens, 300);
  await fs.rename(log, path.join(dir,'one.stalled.jsonl'));
  await fs.writeFile(log, request('retry', 30, 0.50));
  await fs.writeFile(path.join(dir, 'one.lens-data.jsonl'), request('lens', 100, 0.20) +
    line({ type: 'billing', usage_unit: 'usd', total_cost: 0.2 }));
  await fs.writeFile(path.join(dir, 'summary.json'), JSON.stringify({
    one: { local:true, sha:'one', log:'one.log', cost_usd:0.70, status:'clean' },
  }));
  for (const pass of [await usage.poll(), await usage.poll({ final:true })]) {
    assert.equal(pass.tokens, 430);
    assert.equal(pass.costUsd, 1);
    assert.equal(pass.costPartial, true);
    assert.deepEqual(pass.byCommit.one.workers.map(w => w.tokens), [330, 100]);
  }
});
