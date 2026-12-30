'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { until } = require('./helpers');
const { setup } = require('./review-host');
const { bridgeRequest } = require('../src/bridge');

const page = require('node:fs').readFileSync(path.join(__dirname, '..', 'media', 'review.js'), 'utf8');

// Long enough for a publication that must not happen.
const settle = () => new Promise(resolve => setTimeout(resolve, 600));
const open = (host, run) => host.receive({ type: 'gerritHistory', id: host.last().gerritHistory.find(entry => entry.runId === run).id });

test('finished Gerrit reviews are published only when asked to, each once and through the checks of the button', async t => {
  const { file, world, posted, saved, activate, registry } = await setup(t);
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
  const signature = '[AI review - test - Default - lenses - v.0.7.1]';
  assert.deepEqual(await posted(), ['101', '102', '103'].map(number => ['post', number, '--results-dir', '--prefix', signature]),
    'one command for each finished patch, without --force, a vote or the local commit');
  assert.deepEqual(errors.splice(0), ['Not published automatically. #103 PS 1: Publication status is uncertain. Check the patch in Gerrit before retrying.']);
  assert.deepEqual((await registry()).map(entry => [entry.change, entry.run]).sort(), [[101, batch], [102, batch]]);
  const row = number => last().gerritHistory.find(entry => entry.gerrit.change === number && entry.runId !== manual);
  await until(() => row(101)?.gerrit.published && row(102)?.gerrit.published);
  assert.equal(row(103).gerrit.published, false);
  // The local commit of this batch has the same SHA as its patches.
  const { reviews: [found] } = await bridgeRequest(file('storage/connection.json'), 'find_reviews', { change: '102' });
  assert.deepEqual([found.review, found.gerrit_state.change, found.gerrit_state.published], [batch, 102, true]);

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

test('a review lreview repeated with its fallback agent is signed with that agent and waits for the button', async t => {
  const { world, posted, saved, activate, registry } = await setup(t), settings = { gerritSignatureDetails: true };
  saved.set('autoPublish', true); saved.set('lenses', true);
  let { api, errors, stop, receive, last, review } = await activate(undefined, undefined, settings);
  const ran = { agent: 'auggie', model: 'test', effort: null, lenses: 'auggie: locking, memory', fallback_from: null };
  await world({ results: { 402: 'findings' }, entry: { 401: ran,
    402: { agent: 'claude', model: 'claude-sonnet-5-6', effort: null, lenses: null, fallback_from: 'auggie' } } });
  const batch = await review([401, 402]);
  await until(() => errors.length);
  assert.deepEqual(errors.splice(0), ['Not published automatically. #402 PS 1: Augment refused this review, so lreview used Claude Code instead. Check it, then publish it from Reports & History.']);
  const signatures = ['[AI review - test - Default - lenses - v.0.7.1]', '[AI review - claude-sonnet-5-6 - Default - v.0.7.1]'];
  assert.deepEqual((await posted()).map(args => [args[1], args.at(-1)]), [['401', signatures[0]]]);
  assert.equal(api.getReview(batch).signature, signatures[0]);

  const shown = async () => {
    await until(() => last().gerritHistory.length === 2);
    const row = number => last().gerritHistory.find(entry => entry.gerrit.change === number);
    assert.deepEqual([401, 402].map(number => [row(number).agent, row(number).model]), [['auggie', 'test'], ['claude', 'claude-sonnet-5-6']]);
    const cards = [];
    for (const number of [401, 402]) {
      await receive({ type: 'gerritHistory', id: row(number).id });
      const { agent, lenses, signature, fallbackFrom } = last().gerritRun;
      cards.push([agent, lenses, signature, fallbackFrom]);
    }
    assert.deepEqual(cards, [['auggie', true, signatures[0], undefined], ['claude', false, signatures[1], 'auggie']]);
  };
  await shown();
  await stop();
  // The bot name of today is not the one of that review.
  ({ api, errors, stop, receive, last, review } = await activate(undefined, undefined, { ...settings, gerritBotName: 'Later' }));
  await shown();
  await receive({ type: 'publishGerrit', id: last().gerritRun.id });
  assert.deepEqual((await posted()).map(args => [args[1], args.at(-1)]), [['401', signatures[0]], ['402', signatures[1]]]);
  assert.deepEqual((await registry()).map(entry => [entry.change, entry.signature]).sort(), [[401, signatures[0]], [402, signatures[1]]]);
  assert.deepEqual(errors, []);
  await stop();
});

test('a review published without a click is signed in full, whatever the setting, and only that one', async t => {
  const { world, posted, saved, activate, registry } = await setup(t), settings = { gerritBotName: 'Lustre Bot', gerritSignatureDetails: false };
  saved.set('lenses', true);
  let { api, errors, stop, receive, last, review } = await activate(undefined, undefined, settings);
  const short = '[Lustre Bot]', full = '[Lustre Bot - test - Default - lenses - v.0.7.1]', noLenses = '[Lustre Bot - test - Default - v.0.7.1]';
  await until(() => last().lreview?.installed);
  assert.deepEqual([last().gerritSignature, last().gerritAutoSignature], [short, undefined], 'nothing is published without a click yet');
  await receive({ type: 'autoPublish', value: true });
  assert.deepEqual([last().gerritSignature, last().gerritAutoSignature.toLowerCase()], [short, full.toLowerCase()], 'the settings show both');

  // One reviewed with lenses, one without, one that has to wait for the button and a local commit.
  await world({ results: { 501: 'findings' }, entry: { 502: { lenses: null }, 501: { lenses: 'auggie: locking' }, 503: { lenses: 'auggie: locking' } }, refused: [503] });
  const batch = await review([501, 502, 503], { local: true });
  await until(() => errors.length);
  assert.match(errors.splice(0).join(), /#503 PS 1: Publication status is uncertain/);
  const sent = [['501', full], ['502', noLenses], ['503', full]];
  assert.deepEqual((await posted()).map(args => [args[1], args.at(-1)]), sent);
  assert.deepEqual((await registry()).map(entry => [String(entry.change), entry.signature]).sort(), sent.slice(0, 2));
  assert.deepEqual([settings.gerritSignatureDetails, last().gerritSignatureDetails], [false, false], 'the setting stays as it is');

  // The report says the same, once; the local commit of the batch follows the setting.
  const plain = value => value.replace(/[[\]]/g, '\\$&'), folder = path.join(api.getReview(batch).directory, 'artifacts', 'markdown');
  const signedAs = async name => (await fs.readFile(path.join(folder, `${name}.md`), 'utf8')).split('\n').filter(line => line.startsWith('\\['));
  const local = api.getReview(batch).commits.find(sha => !sha.startsWith('gerrit:'));
  const reports = async () => assert.deepEqual([await signedAs('501_ps1'), await signedAs('502_ps1'), await signedAs(local)], [[plain(full)], [plain(noLenses)], [plain(short)]]);
  await reports();
  const shown = async number => { await receive({ type: 'gerritHistory', id: `${batch}:gerrit:${number}:1` }); return last().gerritRun.signature; };
  assert.equal(await shown(501), full);
  await stop();
  ({ api, errors, stop, receive, last, review } = await activate(undefined, undefined, settings));
  await until(() => last().gerritHistory.length === 3);
  assert.equal(await shown(501), full, 'kept over a restart');
  await reports();

  // With the button the setting counts, also after a failed automatic try.
  await world({ delay: 500 });
  const offline = await review([504], { during: () => world({ gerrit: 'disconnected' }) });
  await until(() => errors.some(message => message.startsWith('Gerrit CLI is not connected')));
  await world({});
  await receive({ type: 'gerritHistory', id: offline });
  assert.equal(last().gerritRun.signature, short);
  await receive({ type: 'publishGerrit', id: last().gerritRun.id });
  assert.deepEqual((await posted()).at(-1).slice(1).filter(arg => /^50|^\[/.test(arg)), ['504', short]);

  // The full signature is fixed at the start too: a later bot name is for later reviews.
  errors.length = 0;
  await world({ delay: 500 });
  await review([505], { during: () => { settings.gerritBotName = 'Later'; } });
  await until(async () => (await posted()).at(-1)[1] === '505');
  assert.equal((await posted()).at(-1).at(-1), full);
  await until(() => last().notice === 'Published to Gerrit: #505 PS 1.');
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
