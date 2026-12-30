'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { repository, script, until, extension } = require('./helpers');

const PROJECT = 'fs/lustre-release';
const page = require('node:fs').readFileSync(path.join(__dirname, '..', 'media', 'review.js'), 'utf8');

// The whole extension with stand-ins for lreview, gerrit and an agent. What the
// stand-in for `lreview post` is asked to send is written down, never sent.
async function setup(t) {
  const repo = await repository(t), root = repo.git('rev-parse', '--show-toplevel');
  repo.git('remote', 'add', 'origin', `https://review.whamcloud.com/${PROJECT}`);
  const head = await repo.commit('start\n', 'LU-1 local work');
  const file = name => path.join(repo.directory, name);
  const world = async state => fs.writeFile(file('world.json'), JSON.stringify({ gerrit: 'connected', results: {}, refused: [], ...state }));
  await world({});
  const read = `const fs=require('fs'),path=require('path'),args=process.argv.slice(2),world=JSON.parse(fs.readFileSync(${JSON.stringify(file('world.json'))},'utf8'));`;
  const gerritPath = await script(repo.directory, 'gerrit', `${read}
    if(args[0]==='--version'){console.log('gerrit 0.2.45');process.exit(0);}
    if(args[0]==='check'){console.log(JSON.stringify({status:world.gerrit,message:'made up',authenticated:world.gerrit==='connected'}));process.exit(world.gerrit==='connected'?0:1);}
    const number=args[0]==='info'&&Number(/(\\d+)$/.exec(args[1])[1]);
    if(!number)process.exit(4);
    console.log(JSON.stringify({change_number:number,project:${JSON.stringify(PROJECT)},branch:'master',status:'NEW',subject:'LU-'+number+' change',owner:'Someone',current_patchset:1,patchsets:[{number:1}],current_revision:${JSON.stringify(head)}}));
  `);
  const auggiePath = await script(repo.directory, 'auggie', `
    if(process.argv[2]==='--version')console.log('1.2.2');
    else if(process.argv.slice(2).join(' ')==='auth status')console.log('Logged in.');
    else if(process.argv.slice(2).join(' ')==='model list --json')console.log(JSON.stringify({defaultModelId:'test',models:[{id:'test',selectableEffortLevels:[]}]}));
    else process.exit(2);
  `);
  const lreviewPath = await script(repo.directory, 'lreview', `${read}
    if(args.includes('--version')){console.log('lreview 0.7.1');process.exit(0);}
    if(args.join(' ')==='run --help'){console.log('--lenses [--lens-plan {auto,one,all}]');process.exit(0);}
    const dest=args[args.indexOf('--results-dir')+1],summaryFile=path.join(dest,'summary.json');
    if(args[0]==='post'){
      const summary=JSON.parse(fs.readFileSync(summaryFile,'utf8'));
      fs.appendFileSync(${JSON.stringify(file('posted.jsonl'))},JSON.stringify(args.filter(arg=>arg!==dest))+'\\n');
      if(world.slow)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,world.slow);
      if(world.refused.includes(Number(args[1]))){console.error('GERRIT_PASS=made-up');process.exit(1);}
      summary[args[1]].posted=true;fs.writeFileSync(summaryFile,JSON.stringify(summary));process.exit(0);
    }
    if(args.includes('--post'))process.exit(4);
    fs.mkdirSync(path.join(dest,'markdown'),{recursive:true});
    const summary={},entry=(key,name,value)=>{
      if(['clean','findings'].includes(value.status)){value.markdown='markdown/'+name+'.md';fs.writeFileSync(path.join(dest,value.markdown),'# Review');}
      if(value.status==='findings'){value.json=name+'.json';fs.writeFileSync(path.join(dest,value.json),JSON.stringify({message:'Assessment',comments:{'file.c':[{line:1,message:'(defect) Check this'}]}}));}
      summary[key]=value;if(value.status==='failed')process.exitCode=1;
    };
    for(const arg of args){
      const patch=/\\/\\+\\/(\\d+)\\/1$/.exec(arg);
      if(patch)entry(patch[1],patch[1]+'_ps1',{sha:${JSON.stringify(head)},local:false,number:Number(patch[1]),patchset:1,repository:${JSON.stringify(PROJECT)},base_url:'https://review.whamcloud.com',mode:'full',status:world.results[patch[1]]||'clean'});
      else if(/^[a-f0-9]{40}$/.test(arg))entry(arg,arg,{sha:arg,local:true,status:'clean'});
    }
    const end=()=>{fs.writeFileSync(summaryFile,JSON.stringify(summary));process.exit();};
    console.log('run started');
    if(world.wait)process.on('SIGINT',()=>{process.exitCode=130;end();}),setInterval(()=>{},1000);else setTimeout(end,world.delay||0);
  `);
  const posted = async () => (await fs.readFile(file('posted.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map(JSON.parse);
  const saved = new Map([['agent', 'auggie'], ['model:auggie', { id: 'test', name: 'Test', efforts: [] }], ['autoOpenReports', false]]);
  const activate = async (storage, answer) => {
    const host = await extension(t, { directory: repo.directory, root, head, saved, storage, answer, settings: { gerritPath, auggiePath, lreviewPath } });
    await until(() => host.last().connections?.find(entry => entry.agent === 'auggie')?.status === 'connected' && host.last().gerrit?.status === 'connected');
    // Reviews the patches, and the local commit too when asked, to the end of the batch.
    const review = async (numbers, { local = false, during = async () => {} } = {}) => {
      const { api, errors, receive, last } = host;
      await receive({ type: 'selection', repository: last().repositoryId, sha: head, checked: local });
      for (const number of numbers) await receive({ type: 'addGerritPatch', url: `https://review.whamcloud.com/${number}/1` });
      const before = last().statsRun?.id;
      await receive({ type: 'run' });
      const { id } = last().statsRun;
      assert.notEqual(id, before, errors.join('\n'));
      await during(id);
      await until(() => ['completed', 'failed', 'cancelled'].includes(api.getReview(id).status));
      return id;
    };
    return { ...host, review };
  };
  return { head, world, posted, saved, activate, file, registry: async () => JSON.parse(await fs.readFile(path.join(repo.directory, 'global', 'publications.json'), 'utf8')).publications };
}
// Long enough for a publication that must not happen.
const settle = () => new Promise(resolve => setTimeout(resolve, 600));
const open = (host, run) => host.receive({ type: 'gerritHistory', id: host.last().gerritHistory.find(entry => entry.runId === run).id });

test('finished Gerrit reviews are published only when asked to, each once and through the checks of the button', async t => {
  const { world, posted, saved, activate, registry } = await setup(t);
  let { api, errors, stop, receive, last, review } = await activate();
  assert.equal(last().autoPublish, false, 'off until the user turns it on');
  const manual = await review([100]);
  await settle();
  assert.deepEqual(await posted(), []);
  await receive({ type: 'autoPublish', value: 'true' });
  assert.equal(last().autoPublish, false, 'only the checkbox turns it on');
  await receive({ type: 'autoPublish', value: true });
  assert.deepEqual([last().autoPublish, saved.get('autoPublish')], [true, true]);
  await settle();
  assert.deepEqual(await posted(), [], 'a review finished earlier waits for its button');

  // A batch of everything: a local commit, a clean patch, one with findings, one whose answer is lost, one that failed.
  await world({ results: { 102: 'findings', 104: 'failed' }, refused: [103] });
  const batch = await review([101, 102, 103, 104], { local: true });
  await until(() => errors.length);
  const signature = api.getReview(batch).signature;
  assert.deepEqual(await posted(), ['101', '102', '103'].map(number => ['post', number, '--results-dir', '--prefix', signature]),
    'one command for each finished patch, without --force, a vote or the local commit');
  assert.deepEqual(errors.splice(0), ['Not published automatically. #103 PS 1: Publication status is uncertain. Check the patch in Gerrit before retrying.']);
  assert.deepEqual((await registry()).map(entry => [entry.change, entry.run]).sort(), [[101, batch], [102, batch]]);
  const row = number => last().gerritHistory.find(entry => entry.gerrit.change === number && entry.runId !== manual);
  await until(() => row(101)?.gerrit.published && row(102)?.gerrit.published);
  assert.equal(row(103).gerrit.published, false);

  // A patchset gets one AI review, also without a click. The next patch goes on.
  await world({});
  await review([101, 105]);
  await until(async () => (await posted()).length === 4 && errors.length);
  assert.equal((await posted()).at(-1)[1], '105');
  assert.match(errors.splice(0).join(), /^Not published automatically\. #101 PS 1: PS 1 of change #101 was already published .* A patchset gets one AI review\.$/);

  // The choice is kept, and success is said on the panel.
  await stop();
  ({ api, errors, stop, receive, last, review } = await activate());
  assert.equal(last().autoPublish, true);
  await review([106]);
  await until(() => last().notice === 'Published to Gerrit: #106 PS 1.');
  assert.equal((await posted()).length, 5);
  await review([], { local: true });
  await settle();
  assert.equal((await posted()).length, 5, 'a local commit has nowhere to go');
  assert.deepEqual(errors, []);
  await stop();
});

test('nothing is published without a connection, after Cancel or after the choice is taken back', async t => {
  const { world, posted, saved, activate, registry } = await setup(t);
  saved.set('autoPublish', true); saved.set('autoOpenReports', true);
  const { api, errors, stop, receive, last, review } = await activate();
  // The connection was fine at the start and is gone at the end.
  await world({ delay: 500 });
  const offline = await review([201], { during: () => world({ gerrit: 'disconnected' }) });
  await until(() => errors.some(message => message.startsWith('Gerrit CLI is not connected, so the finished reviews were not published.')));
  assert.deepEqual(await posted(), []);
  // The review waits for its button.
  await world({});
  await receive({ type: 'gerritHistory', id: `${offline}:gerrit:201:1` });
  await receive({ type: 'publishGerrit', id: last().gerritRun.id });
  assert.deepEqual((await registry()).map(entry => entry.change), [201]);

  await world({ wait: true });
  const cancelled = await review([202], { during: async () => { await settle(); await receive({ type: 'cancel' }); } });
  assert.equal(api.getReview(cancelled).status, 'cancelled');
  await world({ delay: 500 });
  await review([203], { during: () => receive({ type: 'autoPublish', value: false }) });
  await settle();
  assert.deepEqual((await posted()).map(args => args[1]), ['201']);

  // A report that cannot be opened in a tab is published all the same.
  await receive({ type: 'autoPublish', value: true });
  errors.length = 0;
  await review([204]);
  await until(async () => (await posted()).length === 2);
  assert.ok(errors.length && !errors.some(message => message.includes('published')), 'this editor opens no documents');
  await until(() => last().notice.startsWith('Published to Gerrit'));

  // The clean-up of failed reviews waits until the batch is published.
  await world({ results: { 206: 'failed' }, slow: 1000 });
  const partial = await review([205, 206]);
  await until(async () => (await posted()).length === 3);
  await receive({ type: 'section', value: 'commits' });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(api.getReview(partial).commits.length, 2, 'untouched on the way to Gerrit');
  await until(() => last().notice === 'Published to Gerrit: #205 PS 1.');
  await until(() => api.getReview(partial).commits.length === 1);
  assert.equal(api.getReview(partial).publications['gerrit:205:1'].status, 'posted');
  await stop();
});

test('the choice needs a Gerrit connection to be turned on, never to be turned off', () => {
  const option = state => {
    const controls = {}, $ = id => controls[id] ||= { classList: { toggle: (name, on) => { controls[id][name] = on; } } };
    const part = (from, to) => page.slice(page.indexOf(from), page.indexOf(to, page.indexOf(from)));
    Function('$', 'state', 't', 'FIX', `${part('function settingBlocked(', 'function renderReviewSettings(')}\n${part('function gerritProblem(', 'function queueProblem(')}\nrenderAutoPublish();`)($, state, text => text, {});
    return [$('autoPublish').checked, $('autoPublish').disabled, $('autoPublishWrap').off, $('autoPublishTip').hidden ? '' : $('autoPublishTip').textContent];
  };
  assert.deepEqual(option({ gerrit: { status: 'connected' } }), [false, false, false, '']);
  assert.deepEqual(option({ gerrit: { status: 'connected' }, autoPublish: true }), [true, false, false, '']);
  for (const gerrit of [undefined, { status: 'checking' }, { status: 'unchecked' }]) assert.deepEqual(option({ gerrit, autoPublish: true }), [true, false, false, ''], 'unknown is not disconnected');
  for (const status of ['missing', 'unconfigured', 'disconnected', 'unavailable', 'error', 'unknown']) {
    const [checked, disabled, dimmed, why] = option({ gerrit: { status } });
    assert.deepEqual([checked, disabled, dimmed], [false, true, true], status);
    assert.match(why, /Gerrit|gerrit-cli/);
    assert.deepEqual(option({ gerrit: { status }, autoPublish: true }), [true, false, false, why], status);
  }
});

test('a later opt-in cannot publish a finished batch, even after quickly toggling off and on', async t => {
  const { file, saved, activate, posted } = await setup(t);
  const { stop, review, receive } = await activate();
  try {
    for (const number of [308, 309]) {
      // Hold the registry while the finish handler saves the unpublished review.
      const release = await require('../src/file-lock').fileLock(file('global/publications.json'), 'busy');
      try {
        await review([number]);
        assert.equal(saved.get('autoPublish') === true, number === 309);
        if (number === 309) await receive({ type: 'autoPublish', value: false });
        await receive({ type: 'autoPublish', value: true });
      } finally { await release(); }
      await settle();
    }
    assert.deepEqual(await posted(), []);
  } finally { await stop(); }
});

test('two windows completing the same patchset send one review', async t => {
  const { world, saved, activate, posted, registry } = await setup(t);
  saved.set('autoPublish', true);
  const a = await activate('first'), b = await activate('second');
  try {
    await world({ slow: 800 });
    const ids = await Promise.all([a.review([307]), b.review([307])]);
    assert.notEqual(ids[0], ids[1]);
    await until(async () => (await registry()).some(entry => entry.change === 307));
    await until(() => a.errors.length + b.errors.length > 0);
    assert.deepEqual((await posted()).map(args => args[1]), ['307']);
    assert.equal((await registry()).length, 1);
  } finally { await a.stop(); await b.stop(); }
});

test('a review whose answer was lost is sent once, whatever starts it again, until the user has looked at Gerrit', async t => {
  const { world, posted, saved, activate, registry } = await setup(t), questions = [];
  let allow = false;
  const answer = (message, choices) => { questions.push(message); return allow ? choices[0] : undefined; };
  saved.set('autoPublish', true);
  await world({ refused: [401] });
  let a = await activate('first', answer);
  const first = await a.review([401]);
  await until(() => a.errors.some(message => message.includes('uncertain')));
  await until(() => a.last().busy === false);
  await a.stop();

  // Restarted, and in a second window; both review the patchset again.
  a = await activate('first', answer);
  const b = await activate('second', answer);
  try {
    await until(() => a.last().gerritHistory.length);
    await open(a, first);
    await until(() => a.last().gerritRun?.publication.status === 'unknown');
    const again = [];
    for (const window of [a, b]) {
      again.push(await window.review([401]));
      await until(() => window.errors.some(message => message.includes('uncertain')));
      await open(window, again.at(-1));
      await until(() => window.last().gerritRun?.publication.status === 'unknown');
      await window.receive({ type: 'publishGerrit', id: window.last().gerritRun.id });
    }
    assert.equal((await posted()).length, 1);

    // It is not there: asked once more, then any window may send it.
    await world({});
    await b.receive({ type: 'settlePublication', id: b.last().gerritRun.id, published: false });
    assert.equal(b.last().gerritRun.publication.status, 'unknown', 'the question was not confirmed');
    allow = true;
    await b.receive({ type: 'settlePublication', id: b.last().gerritRun.id, published: false });
    assert.equal(questions.filter(message => message === 'Allow publishing PS 1 of change #401 again?').length, 2);
    assert.equal(b.last().gerritRun.publication.status, 'ready');
    await b.receive({ type: 'publishGerrit', id: b.last().gerritRun.id });
    assert.equal((await posted()).length, 2);
    assert.deepEqual((await registry()).map(entry => [entry.change, entry.run]), [[401, again[1]]]);
    assert.deepEqual(b.errors.filter(message => !message.includes('uncertain')), []);
  } finally { await a.stop(); await b.stop(); }
});

test('a damaged record of publications stops them in the panel until it is restored', async t => {
  const { posted, activate, file, registry } = await setup(t), warnings = [];
  let host = await activate('first');
  const id = await host.review([402]);
  await host.stop();
  const record = file('global/publications.json'), damaged = (await fs.readFile(record, 'utf8')).slice(0, -1);
  await fs.writeFile(record, damaged);
  host = await activate('first', message => { warnings.push(message); });
  try {
    await until(() => warnings.some(message => message.includes('damaged')));
    await until(() => host.last().gerritHistory.length);
    assert.equal(host.last().publicationsDamaged, true);
    await open(host, id);
    await host.receive({ type: 'publishGerrit', id: host.last().gerritRun.id });
    assert.match(host.errors.splice(0).join(), /damaged/);
    assert.deepEqual(await posted(), []);
    assert.equal(await fs.readFile(record, 'utf8'), damaged);
    await host.receive({ type: 'restorePublications' });
    assert.equal(host.last().publicationsDamaged, false);
    assert.equal((await fs.readdir(file('global'))).filter(name => name.includes('.damaged-')).length, 1);
    await host.receive({ type: 'publishGerrit', id: host.last().gerritRun.id });
    assert.deepEqual((await registry()).map(entry => entry.change), [402]);
    assert.deepEqual(host.errors, []);
  } finally { await host.stop(); }
});
