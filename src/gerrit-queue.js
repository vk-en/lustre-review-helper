'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { fileLock } = require('./file-lock');
const { runGerrit } = require('./gerrit-cli');
const { branchConflict, landedSince } = require('./gerrit-links');
const { buildRequest, lastWordIsBuild, lastWords, waitsForBuild, needsBuild } = require('./gerrit-build');
const { t } = require('./l10n');

// The changes where the Gerrit account is a reviewer, for the Waiting Review
// and In progress tabs. gerrit-dashboard reads Gerrit once per refresh: votes,
// CI state and patchset history. Owner replies come from gerrit-cli's comment
// timeline. The last snapshot of each project is shared by all windows.
const ORIGIN = 'https://review.whamcloud.com';
const PROJECT = /^[\w.-]+(?:\/[\w.-]+)*$/;
const validProject = name => typeof name === 'string' && name.length <= 200 && PROJECT.test(name) && !name.split('/').some(part => part === '.' || part === '..');
// Default for a native patch when an older snapshot omits its review threshold.
const READY_VOTES = 2;
const PROJECT_LIMIT = 20;
// Refreshed by itself this often, by whichever window of the project gets there first.
const AUTO_REFRESH = 5 * 60 * 1000;
// What Gerrit said about a conflict holds until something lands on the branch.
// That is asked for after this long, in one question for all changes. Whatever
// else can bring a conflict, such as an abandoned change below, shows when each
// change is asked about again, after the longer time.
const CONFLICT_AGE = 30 * 60 * 1000;
const CONFLICT_MAX = 6 * 60 * 60 * 1000;
const CONFLICTS_AT_ONCE = 5;
// The times of answers are of this computer, those of landed changes are Gerrit's.
const CLOCKS_APART = 5 * 60 * 1000;
const FILTERS = {
  waiting: ['ciFailed', 'ciRunning', 'plusOther', 'negOther', 'ready'],
  progress: ['noUpdates', 'mine', 'ciFailed', 'ciRunning', 'ready', 'negOther'],
};
const DEFAULT_FILTERS = { waiting: ['ciFailed', 'ciRunning'], progress: ['mine', 'ciFailed', 'ciRunning'] };
// In progress, in the order of its groups: new code since my review, an owner
// reply, only a rebase while comments are open, a conflict with the branch,
// nothing since, an update Gerrit kept my +1 for, my +1, and ready for landing,
// whoever voted.
const PROGRESS = ['newps', 'replied', 'rebased', 'conflict', 'author', 'kept', 'mine', 'ready'];
const KINDS = ['waiting', ...PROGRESS];
// What the patchsets since my review changed, as Gerrit says.
const UPDATES = ['rebase', 'message', 'code'];
const CI = ['passed', 'running', 'failed'];
const STEPS = ['passed', 'running', 'failed', 'none'];

const text = (value, max = 300) => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, max) : '';
const integer = (value, min = 1) => Number.isSafeInteger(value) && value >= min ? value : undefined;
const iso = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(Date.parse(value)).toISOString() : undefined;

// Gerrit writes UTC as 'YYYY-MM-DD HH:MM:SS.nnnnnnnnn'.
function gerritTime(value) {
  const match = typeof value === 'string' && value.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/);
  if (!match) return undefined;
  const time = Date.parse(`${match[1]}T${match[2]}Z`);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

async function refreshDashboard(binary, { dataDir, project, cwd, signal, timeout = 300000 }) {
  try { await runGerrit(binary, ['refresh', '--projects', project], cwd, { signal, timeout, maxBuffer: 4 * 1024 * 1024, env: { GD_DATA_DIR: dataDir } }); }
  catch (error) {
    // The code tells the view which fix to offer next to the message.
    const [message, code] = error.configuration ? [error.message, 'gerrit'] :
      error.name === 'AbortError' ? [t('Refreshing Gerrit reviews was cancelled.'), 'cancelled'] :
      error.killed ? [t('Refreshing Gerrit reviews timed out. Check your connection or VPN, then refresh.'), 'timeout'] :
      error.code === 2 ? [t('gerrit-dashboard cannot tell which Gerrit account is yours. Set GERRIT_USER in the Gerrit CLI configuration, then refresh.'), 'account'] :
      [t('Could not read your reviews from Gerrit. Check the Gerrit connection in AI Settings, then refresh.'), 'gerrit'];
    throw Object.assign(new Error(message), { code });
  }
}

// gerrit-dashboard writes users/<account>/snapshot.json under its data directory.
async function latestSnapshot(dataDir) {
  const users = path.join(dataDir, 'users');
  let best;
  for (const entry of await fs.readdir(users, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const file = path.join(users, entry.name, 'snapshot.json');
    const stat = await fs.lstat(file).catch(() => null);
    if (stat?.isFile() && stat.size <= 64 * 1024 * 1024 && (!best || stat.mtimeMs > best.mtimeMs)) best = { file, mtimeMs: stat.mtimeMs };
  }
  if (!best) throw new Error(t('gerrit-dashboard saved no review data. Update gerrit-dashboard, then refresh.'));
  try { return JSON.parse(await fs.readFile(best.file, 'utf8')); }
  catch { throw new Error(t('gerrit-dashboard saved unreadable review data. Update gerrit-dashboard, then refresh.')); }
}

// What was said on a change: `timeline` has every comment, `messages` the change
// messages, also those Gerrit writes itself, such as about an upload. In one
// call: gerrit-cli reads all of it from Gerrit for each part it is asked to show.
async function readDiscussion(binary, number, cwd, { signal, timeout = 30000 } = {}) {
  const stdout = await runGerrit(binary, ['comments', `${ORIGIN}/${number}`, '--all', '--no-context', '--include-system'], cwd,
    { signal, timeout, maxBuffer: 16 * 1024 * 1024 }).catch(error => { throw error.configuration ? error : new Error('Could not read Gerrit comments.'); });
  let data;
  try { data = JSON.parse(stdout); } catch {}
  if (!Array.isArray(data?.threads) || !Array.isArray(data.review_messages)) throw new Error('Gerrit CLI returned invalid comments.');
  const entry = said => ({ patch_set: said?.patch_set, author: said?.author?.name, message: said?.message });
  return {
    timeline: data.threads.flatMap(thread => [thread?.root_comment, ...(Array.isArray(thread?.replies) ? thread.replies : [])]).map(comment => ({ ...entry(comment), updated: comment?.updated })),
    messages: data.review_messages.map(message => ({ ...entry(message), date: message?.date })),
  };
}

// The newest comment by the owner after my last message, from a timeline.
// Patchset-level replies count: Gerrit keeps reply text as such a comment.
function ownerReply(data, owner, since) {
  if (!owner) return undefined;
  let latest;
  for (const entry of Array.isArray(data?.timeline) ? data.timeline : []) {
    if (text(entry?.author, 200) !== owner) continue;
    const at = gerritTime(entry.updated);
    if (at && (!since || at > since) && (!latest || at > latest)) latest = at;
  }
  return latest;
}

// What the patchsets after `since` changed. The first line of Gerrit's message
// about an upload tells: 'Uploaded patch set 5: Patch Set 4 was rebased. Commit
// message was updated.' It is silent about new code, and a patchset without a
// message counts as new code too.
function updateSince(data, since, ps) {
  const uploads = new Map();
  for (const entry of Array.isArray(data?.messages) ? data.messages : []) {
    const found = typeof entry?.message === 'string' && /^(?:Uploaded patch set|Patch Set) (\d+)(?:: (Patch Set \d+ was rebased|Commit message was updated|New patch set was added with same tree)(.*))?/.exec(entry.message);
    if (found?.[2]) uploads.set(Number(found[1]), /Commit message was updated/.test(found[2] + found[3]) ? 'message' : 'rebase');
  }
  let update = 'rebase';
  for (let number = since + 1; number <= ps; number++) {
    if (!uploads.has(number)) return 'code';
    if (uploads.get(number) === 'message') update = 'message';
  }
  return update;
}

function ciState(record) {
  const build = { SUCCESS: 'passed', FAILURE: 'failed', BUILDING: 'running' }[record.build?.state] || 'none';
  const state = record.test?.state;
  // Failures that are all being retested again count as still running.
  const tests = state === 'PASS' ? 'passed' : state === 'FAIL' ? record.test?.all_failures_retesting === true ? 'running' : 'failed' :
    state === 'RUNNING' ? 'running' : 'none';
  const failed = build === 'failed' || tests === 'failed' || record.gate === 'FAIL';
  return { build, tests, ci: failed ? 'failed' : record.gate === 'OK' ? 'passed' : 'running',
    failedTests: (Array.isArray(record.test?.failed_tests) ? record.test.failed_tests : []).map(test => text(test?.name, 120)).filter(Boolean).slice(0, 5) };
}

// One change where I am a reviewer; undefined when it does not belong here.
function change(record, me, project) {
  const number = integer(record?.number), ps = integer(record?.ps);
  if (!number || !ps || record.project !== project || record.status !== 'NEW' || record.wip === true || record.owner_id === me) return undefined;
  const review = record.review || {};
  const votes = (Array.isArray(review.humans) ? review.humans : [])
    .filter(vote => Number.isSafeInteger(vote?.value) && vote.value !== 0 && vote.account_id !== record.owner_id)
    .map(vote => ({ name: text(vote.name, 200) || 'Gerrit user', value: Math.max(-2, Math.min(2, vote.value)), ...(vote.account_id === me ? { me: true } : {}) }));
  const others = votes.filter(vote => !vote.me);
  const myVote = Number.isSafeInteger(review.my_vote) ? Math.max(-2, Math.min(2, review.my_vote)) : 0;
  const prior = integer(review.prior_vote?.ps) && Number.isSafeInteger(review.prior_vote?.value) ?
    { ps: review.prior_vote.ps, value: Math.max(-2, Math.min(2, review.prior_vote.value)) } : undefined;
  // My last message, vote or comment. Its patchset is the one current then.
  const mine = gerritTime(record.activity?.me);
  const uploads = [...(Array.isArray(record.ps_history) ? record.ps_history : []), { ps, date: record.ps_created }].map(entry => ({ ps: integer(entry?.ps), at: gerritTime(entry?.date) }))
    .filter(entry => entry.ps && entry.at);
  const atMine = mine ? uploads.filter(entry => entry.at <= mine).reduce((best, entry) => Math.max(best, entry.ps), 0) : 0;
  const reviewed = myVote !== 0 || !!prior || !!mine;
  // My vote can be on a newer patchset than the one I saw: Gerrit copies it when the code is the same.
  const myPs = !reviewed ? undefined : Math.min(ps, Math.max(prior?.ps || 0, atMine)) || ps;
  const negative = review.neg === true || votes.some(vote => vote.value < 0);
  const voteThreshold = integer(review.threshold, 0) ?? (record.backport === true ? 1 : READY_VOTES);
  const passed = typeof review.pass === 'boolean' ? review.pass : votes.filter(vote => vote.value > 0).length >= voteThreshold;
  const ci = ciState(record), buildAt = gerritTime(record.build?.when);
  return { number, ps, subject: text(record.subject) || `Change ${number}`, owner: text(record.owner, 200), branch: text(record.branch, 200),
    updated: gerritTime(record.updated), psCreated: gerritTime(record.ps_created), reviewed, myVote, ...(myPs ? { myPs } : {}),
    ...(prior ? { prior } : {}), ...(mine ? { lastMine: mine } : {}), ...ci, ...(buildAt ? { buildAt } : {}), votes,
    unresolved: integer(record.unresolved, 0) || 0, plusOther: others.some(vote => vote.value > 0), negOther: others.some(vote => vote.value < 0),
    voteThreshold, ready: ci.ci === 'passed' && passed && !negative && !record.blockers?.length };
}

// AI reviews in a comment timeline: comments signed as lreview signs them,
// '[AI review - opus]' or a bot name, bold or plain, or by the Lustre AI
// review bot. A bracket alone is not enough: '[nit]' is a reviewer's note.
const AI_BOTS = new Set(['Gerrit AI review for Lustre', 'aireview']);
const SIGNATURE = /^\s*(?:\*\*)?\\?\[([^\]\n]{1,200}?)\\?\](?:\*\*)?(?:\s|$)/;
const AI_WORDS = /\b(?:ai|bot|review|llm|claude|codex|gpt|opus|sonnet|haiku|fable|gemini|augment|auggie)\b/i;
function aiReviews(data, patchset) {
  const groups = new Map();
  for (const entry of Array.isArray(data?.timeline) ? data.timeline : []) {
    const ps = Number(entry?.patch_set);
    if (!Number.isSafeInteger(ps) || (patchset !== undefined && ps !== patchset)) continue;
    const author = text(entry.author, 200) || 'Gerrit user';
    const signed = typeof entry.message === 'string' ? entry.message.match(SIGNATURE)?.[1]?.trim() : undefined;
    const signature = signed && AI_WORDS.test(signed) ? text(signed, 200) : AI_BOTS.has(author) ? author : undefined;
    const at = gerritTime(entry.updated);
    if (!signature || !at) continue;
    const key = `${ps}\n${author}\n${signature}`;
    const group = groups.get(key) || { patchset: ps, author, signature, count: 0, at };
    group.count++;
    if (at > group.at) group.at = at;
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => a.at.localeCompare(b.at) || a.author.localeCompare(b.author));
}

// Kind and filter flags, once owner replies are known.
const moved = item => item.reviewed && item.myPs < item.ps;
function progressKind(item) {
  // Whatever else happened, such a change needs a rebase before it can land.
  if (item.conflict) return 'conflict';
  if (item.ready) return 'ready';
  if (item.myVote > 0) return moved(item) ? 'kept' : 'mine';
  // A rebase answers no comment. A new commit message can.
  const rebased = moved(item) && item.update === 'rebase';
  if (moved(item) && !rebased) return 'newps';
  if (item.replyAt) return 'replied';
  return !rebased ? 'author' : item.unresolved || item.myVote < 0 ? 'rebased' : 'newps';
}
function finish(item) {
  const kind = item.reviewed ? progressKind(item) : 'waiting';
  return { ...item, kind, mine: kind === 'mine', noUpdates: item.reviewed && item.myPs === item.ps && !item.replyAt,
    ciFailed: item.ci === 'failed', ciRunning: item.ci === 'running' };
}

const CI_RANK = { passed: 0, running: 1, failed: 2 };
const eventTime = item => (['newps', 'rebased', 'kept'].includes(item.kind) ? item.psCreated : item.kind === 'replied' ? item.replyAt : item.updated) || '';
const order = {
  waiting: (a, b) => CI_RANK[a.ci] - CI_RANK[b.ci] || (b.updated || '').localeCompare(a.updated || '') || a.number - b.number,
  progress: (a, b) => PROGRESS.indexOf(a.kind) - PROGRESS.indexOf(b.kind) || eventTime(b).localeCompare(eventTime(a)) || a.number - b.number,
};

function classify(snapshot, project) {
  const me = snapshot?.self?.account_id;
  if (!Number.isSafeInteger(me) || !snapshot.reviews || typeof snapshot.reviews !== 'object') {
    throw new Error(t('gerrit-dashboard returned review data in an unknown format. Update gerrit-dashboard, then refresh.'));
  }
  if (Array.isArray(snapshot.projects) && snapshot.projects.length && !snapshot.projects.includes(project)) {
    throw new Error(t('gerrit-dashboard returned reviews of another project instead of {project}. Refresh again.', { project }));
  }
  // The dashboard lists a change once. One the account also carries for its
  // owner is only under carry, with every role it has there.
  const records = groups => Object.values(groups && typeof groups === 'object' ? groups : {}).flatMap(list => Array.isArray(list) ? list : []);
  const carried = records(snapshot.carry).filter(record => Array.isArray(record?.roles) && record.roles.includes('review'));
  const seen = new Map(), waiting = [], progress = [];
  for (const record of [...records(snapshot.reviews), ...carried]) {
    const item = change(record, me, project);
    if (!item || seen.has(item.number)) continue;
    seen.set(item.number, record);
    (item.reviewed ? progress : waiting).push(item);
  }
  return { account: text(snapshot.self.name, 200) || text(snapshot.self.username, 200), waiting, progress,
    // A listed change, had my last message on it been the one of this time, or none.
    asOf: (number, at) => { const found = seen.get(number); return change({ ...found, activity: { ...found.activity, me: at } }, me, project); } };
}

// Saved entries are re-checked on load: the file is shared by every window.
function restore(item) {
  if (!item || typeof item !== 'object') return undefined;
  const number = integer(item.number), ps = integer(item.ps);
  if (!number || !ps || !KINDS.includes(item.kind) || !CI.includes(item.ci)) return undefined;
  const votes = (Array.isArray(item.votes) ? item.votes : []).filter(vote => Number.isSafeInteger(vote?.value) && vote.value !== 0).slice(0, 30)
    .map(vote => ({ name: text(vote.name, 200) || 'Gerrit user', value: Math.max(-2, Math.min(2, vote.value)), ...(vote.me === true ? { me: true } : {}) }));
  const prior = integer(item.prior?.ps) && Number.isSafeInteger(item.prior?.value) ? { ps: item.prior.ps, value: Math.max(-2, Math.min(2, item.prior.value)) } : undefined;
  const flags = Object.fromEntries(['reviewed', 'plusOther', 'negOther', 'ready', 'mine', 'noUpdates', 'ciFailed', 'ciRunning', 'replyUnknown', 'aiChecked', 'conflict', 'conflictUnknown'].map(key => [key, item[key] === true]));
  const aiOthers = (Array.isArray(item.aiOthers) ? item.aiOthers : []).slice(0, 10).flatMap(entry => {
    const at = iso(entry?.at), count = integer(entry?.count);
    return at && count ? [{ author: text(entry.author, 200) || 'Gerrit user', signature: text(entry.signature, 200), count, at }] : [];
  });
  return { number, ps, subject: text(item.subject) || `Change ${number}`, owner: text(item.owner, 200), branch: text(item.branch, 200),
    ...Object.fromEntries(['updated', 'psCreated', 'lastMine', 'lastMessage', 'replyAt', 'buildAt', 'buildAsked', 'buildPending', 'conflictAt', 'branchAt'].map(key => [key, iso(item[key])]).filter(([, value]) => value)),
    myVote: Number.isSafeInteger(item.myVote) ? Math.max(-2, Math.min(2, item.myVote)) : 0, ...(integer(item.myPs) ? { myPs: item.myPs } : {}), ...(UPDATES.includes(item.update) ? { update: item.update } : {}),
    ...(prior ? { prior } : {}), ci: item.ci, build: STEPS.includes(item.build) ? item.build : 'none', tests: STEPS.includes(item.tests) ? item.tests : 'none',
    failedTests: (Array.isArray(item.failedTests) ? item.failedTests : []).map(name => text(name, 120)).filter(Boolean).slice(0, 5),
    votes, voteThreshold: integer(item.voteThreshold, 0) ?? READY_VOTES,
    unresolved: integer(item.unresolved, 0) || 0, kind: item.kind, ...(aiOthers.length ? { aiOthers } : {}), ...flags };
}

function restoreProject(entry) {
  if (!entry || !iso(entry.refreshedAt)) return undefined;
  const list = values => (Array.isArray(values) ? values : []).map(restore).filter(Boolean);
  const waiting = list(entry.waiting).filter(item => item.kind === 'waiting');
  const progress = list(entry.progress).filter(item => item.kind !== 'waiting');
  // readAt: when the refresh began to read Gerrit. Its data is no newer than that.
  return { refreshedAt: iso(entry.refreshedAt), readAt: iso(entry.readAt) || iso(entry.refreshedAt), account: text(entry.account, 200), waiting, progress };
}

async function mapLimit(items, limit, fn) {
  let next = 0;
  const results = [];
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const at = next++; results[at] = await fn(items[at]); }
  }));
  return results;
}

// The lists after a review of this patchset was published: only its card
// moves. undefined: the lists do not have the patchset.
function publishedReview(saved, number, patchset, at) {
  const item = saved && [...saved.waiting, ...saved.progress].find(entry => entry.number === number);
  if (!item || item.ps !== patchset) return undefined;
  const updated = finish({ ...item, reviewed: true, myPs: patchset, lastMine: at, lastMessage: undefined, replyAt: undefined, update: undefined, replyUnknown: false });
  return { ...saved, waiting: saved.waiting.filter(entry => entry.number !== number),
    progress: [...saved.progress.filter(entry => entry.number !== number), updated].sort(order.progress) };
}

// CI of a change that waits for Jenkins after BUILD: it is under way again, so it
// counts as running everywhere, and as failed again when no answer comes. That
// depends on the time, so it is worked out when a list is asked for, never saved.
const underWay = (item, now) => waitsForBuild(item, now) ? finish({ ...item, ci: 'running' }) : item;
// A change in progress as it is shown: one with a conflict is not ready to land.
function shownProgress(item, now) {
  const shown = underWay(item, now);
  if (shown.conflictUnknown) return finish({ ...shown, ready: false, conflictAt: undefined });
  return shown.kind === 'conflict' ? { ...shown, ready: false } : shown;
}
// What Gerrit said about a conflict counts for the patchset it was asked about.
// conflictAt: when that was. branchAt: until when nothing landed on its branch since.
function withConflict(item, known) {
  if (!known || known.ps !== item.ps) return item;
  if (known.conflictUnknown) return { ...item, conflict: known.conflict ?? item.conflict, conflictUnknown: true };
  return known.conflictAt ? { ...item, conflict: known.conflict, conflictAt: known.conflictAt, branchAt: known.branchAt, conflictUnknown: false } : item;
}
const conflictSeen = item => Date.parse(item.branchAt || item.conflictAt);

// The lists after BUILD was sent on this patchset. The change stays in its list.
function requestedBuild(saved, number, patchset, at, state = 'sent') {
  const ask = items => items.map(item => item.number === number && item.ps === patchset ?
    { ...item, buildAsked: state === 'sent' ? at : item.buildAsked, buildPending: state === 'pending' ? at : undefined } : item);
  return saved && { ...saved, waiting: ask(saved.waiting), progress: ask(saved.progress) };
}

// A failed discussion read or a concurrent refresh must not forget a request.
// Only Jenkins, a new patchset or the expiry of the request ends the wait.
function keepBuild(item, old, now) {
  if (!old || old.ps !== item.ps || !['failed', 'none'].includes(item.build)) return item;
  const newer = at => at && (!item.buildAt || at > item.buildAt);
  if (newer(old.buildAsked) && (!item.buildAsked || old.buildAsked > item.buildAsked)) item.buildAsked = old.buildAsked;
  if (newer(old.buildPending) && !waitsForBuild(item, now)) item.buildPending = old.buildPending;
  return item;
}

class GerritQueue {
  constructor({ file, dataDir, findDashboard, findGerrit, changed = () => {}, refresh = refreshDashboard, discussion = readDiscussion, conflicts = branchConflict, landed = landedSince, now = Date.now }) {
    Object.assign(this, { file, dataDir, findDashboard, findGerrit, changed, refreshCommand: refresh, discussion, conflicts, landed, now });
    this.projects = {};
    this.pending = new Map();
    this.checks = new Map();
    this.controller = new AbortController();
    this.errors = new Map();
    this.version = undefined;
  }

  async load() {
    const stat = await fs.stat(this.file).catch(() => null);
    if (!stat) { this.projects = {}; this.version = undefined; return; }
    let data;
    try { data = JSON.parse(await fs.readFile(this.file, 'utf8')); } catch { return; }
    const projects = {};
    for (const [project, entry] of Object.entries(data?.projects && typeof data.projects === 'object' ? data.projects : {})) {
      const restored = validProject(project) && restoreProject(entry);
      if (restored) projects[project] = restored;
    }
    this.projects = projects; this.version = stat.mtimeMs;
  }

  // Picks up a refresh made in another window. Writes replace the file by
  // rename, so a read without the lock always sees a whole file.
  async reload() {
    const stat = await fs.stat(this.file).catch(() => null);
    if ((stat?.mtimeMs) === this.version) return false;
    await this.load();
    return true;
  }

  get(project) {
    const saved = project ? this.projects[project] : undefined;
    const error = project ? this.errors.get(project) : undefined, now = this.now();
    return { refreshing: !!project && this.pending.has(project), error: error?.message, ...(error?.code ? { errorCode: error.code } : {}),
      loaded: !!saved, refreshedAt: saved?.refreshedAt, ...(saved ? { readAt: saved.readAt } : {}), account: saved?.account,
      waiting: (saved?.waiting || []).map(item => underWay(item, now)).sort(order.waiting), progress: (saved?.progress || []).map(item => shownProgress(item, now)).sort(order.progress) };
  }

  // An automatic refresh never waits for another window: if one is already
  // refreshing the project, or did so recently, this window leaves it alone.
  refresh(project, cwd, { auto = false, force = false } = {}) {
    if (this.disposed || !validProject(project)) return Promise.resolve();
    if (this.pending.has(project)) return this.pending.get(project);
    if (!auto) this.errors.delete(project);
    const pending = this.run(project, cwd, auto, force)
      .catch(error => { this.errors.set(project, { message: error.message, ...(typeof error.code === 'string' ? { code: error.code } : {}) }); })
      .finally(() => { this.pending.delete(project); if (this.disposed) return; this.changed(); if (!this.errors.has(project)) void this.checkConflicts(project, cwd); });
    this.pending.set(project, pending);
    this.changed();
    return pending;
  }

  // For a caller that cannot wait as long as gerrit-dashboard may need: the
  // lists after a refresh, or, when it takes longer, what is known by then. It
  // goes on, and the next call joins it. An error is told once it happened: only
  // refresh tries again.
  async settled(project, cwd, { refresh = false, wait = 25000 } = {}) {
    const { refreshing, loaded, error } = this.get(project);
    if (refresh || refreshing || !loaded && !error) {
      let timer;
      await Promise.race([this.refresh(project, cwd), new Promise(resolve => { timer = setTimeout(resolve, wait); })]);
      clearTimeout(timer);
    }
    return this.get(project);
  }

  // The lists as Gerrit has them now, for an action on their changes.
  async current(project, cwd) {
    while (this.pending.has(project)) await this.pending.get(project);
    await this.refresh(project, cwd, { force: true });
    const data = this.get(project);
    if (!this.disposed && !data.error && data.loaded) return data;
    throw new Error(data.error || t('Could not read your reviews from Gerrit. Check the Gerrit connection in AI Settings, then refresh.'));
  }

  // One data directory per project: windows on other projects never share a snapshot.
  directory(project) { return path.join(this.dataDir, crypto.createHash('sha256').update(project).digest('hex').slice(0, 16)); }

  async run(project, cwd, auto = false, force = false) {
    const dashboard = await this.findDashboard().catch(error => {
      if (error?.code === 'version') throw error;
      throw Object.assign(new Error(t('Install gerrit-dashboard to list the changes where you are a reviewer. See AI Settings → Utilities.')), { code: 'dashboard' });
    });
    const dataDir = this.directory(project), { signal } = this.controller;
    signal.throwIfAborted();
    let release;
    try { release = await fileLock(path.join(dataDir, 'refresh'), t('Another VS Code window is refreshing these Gerrit reviews. Try again shortly.'), { timeout: auto ? 0 : 330000, signal }); }
    catch (error) { if (auto) return; throw error; }
    try {
      await this.reload();
      const previous = this.projects[project];
      // Another window refreshed this project while this one waited, or, for
      // an automatic refresh, within the last interval.
      if (!force && previous && this.now() - Date.parse(previous.refreshedAt) < (auto ? AUTO_REFRESH - 30000 : 20000)) return;
      if (auto) this.errors.delete(project);
      const readAt = new Date(this.now()).toISOString();
      signal.throwIfAborted();
      await this.refreshCommand(dashboard, { dataDir, project, cwd, signal });
      signal.throwIfAborted();
      const result = classify(await latestSnapshot(dataDir), project);
      // What was said, read again only for changes updated since the last
      // refresh: owner replies and what a newer patchset changed for In
      // progress, and other people's AI reviews and an unanswered BUILD of the
      // current patchset for both lists.
      const known = new Map([...(previous?.waiting || []), ...(previous?.progress || [])].map(item => [item.number, item]));
      const gerrit = await this.findGerrit().catch(() => undefined);
      // My own BUILD is no review: the change counts as of what I said before it.
      const before = (item, at) => ({ ...result.asOf(item.number, at), lastMessage: item.lastMine });
      const items = await mapLimit([...result.waiting, ...result.progress], 5, async item => {
        if (signal.aborted) return item;
        const old = known.get(item.number);
        if (old && old.aiChecked && !old.replyUnknown && old.ps === item.ps && old.updated === item.updated && (old.lastMessage || old.lastMine) === item.lastMine) {
          const next = old.lastMessage ? before(item, old.lastMine) : item;
          // Earlier versions did not save what a newer patchset changed.
          if (!moved(next) || old.update) {
            if (next.reviewed && old.replyAt) next.replyAt = old.replyAt;
            if (old.aiOthers) next.aiOthers = old.aiOthers;
            if (moved(next)) next.update = old.update;
            next.aiChecked = true;
            return next;
          }
        }
        if (!gerrit) { item.replyUnknown = true; return item; }
        let next = item;
        try {
          const data = await this.discussion(gerrit, item.number, cwd, { signal });
          if (lastWordIsBuild(data, result.account, item.lastMine)) {
            const earlier = old?.lastMine < item.lastMine && !lastWordIsBuild(data, result.account, old.lastMine) ? old.lastMine : undefined;
            const said = [lastWords(data, result.account), earlier].filter(Boolean).sort().at(-1);
            if (said !== item.lastMine) next = before(item, said);
          }
          const reply = next.reviewed ? ownerReply(data, next.owner, next.lastMine) : undefined;
          if (reply) next.replyAt = reply;
          const others = aiReviews(data, next.ps).filter(review => review.author !== result.account)
            .map(({ author, signature, count, at }) => ({ author, signature, count, at }));
          if (others.length) next.aiOthers = others;
          const asked = ['failed', 'none'].includes(next.build) && buildRequest(data, next.ps, next.buildAt);
          if (asked) next.buildAsked = asked;
          if (moved(next)) next.update = updateSince(data, next.myPs, next.ps);
          next.aiChecked = true;
        } catch {
          // Asked again at the next refresh; until then a newer patchset counts as new code.
          next.replyUnknown = true;
        }
        return next;
      });
      signal.throwIfAborted();
      const refreshedAt = new Date(this.now()).toISOString();
      await this.save(project, saved => {
        // The newest answers about conflicts: they are read beside a refresh.
        const conflicts = new Map((saved?.progress || []).map(item => [item.number, item]));
        const entry = { refreshedAt, readAt, account: result.account, waiting: items.filter(item => !item.reviewed).map(finish).sort(order.waiting),
          progress: items.filter(item => item.reviewed).map(item => finish(withConflict(item, conflicts.get(item.number)))).sort(order.progress) };
        // Merge under the write lock, including work from other windows.
        const builds = new Map([...(saved?.waiting || []), ...(saved?.progress || [])].map(item => [item.number, item]));
        for (const item of [...entry.waiting, ...entry.progress]) keepBuild(item, builds.get(item.number), this.now());
        return (saved?.progress || []).filter(item => item.lastMine > readAt).reduce((next, item) => publishedReview(next, item.number, item.ps, item.lastMine) || next, entry);
      });
    } finally { await release(); }
  }

  // Which In progress changes conflict with their branch. Gerrit tells it for one
  // change at a time and can need seconds for each, so it is asked beside the
  // lists, by one window: nobody waits for it, and every few answers show at once.
  checkConflicts(project, cwd) {
    if (!this.disposed && !this.checks.has(project) && this.conflictsDue(project).length) {
      this.checks.set(project, this.readConflicts(project, cwd).catch(() => {}).finally(() => { this.checks.delete(project); }));
    }
    return this.checks.get(project);
  }

  // A change gets a conflict when another one lands, without an update of its own:
  // so it is asked for each new patchset, and again after that. First come those
  // not asked for yet, and of them the ones whose group a conflict proves wrong.
  conflictsDue(project) {
    const early = item => ['kept', 'ready'].includes(item.kind) ? 0 : 1;
    return (this.projects[project]?.progress || []).filter(item => !(this.now() - conflictSeen(item) < CONFLICT_AGE) || this.now() - Date.parse(item.conflictAt) >= CONFLICT_MAX)
      .sort((a, b) => (a.conflictAt || '').localeCompare(b.conflictAt || '') || early(a) - early(b));
  }

  async readConflicts(project, cwd) {
    const gerrit = await this.findGerrit();
    if (!gerrit || this.disposed) return;
    let release;
    try { release = await fileLock(path.join(this.directory(project), 'conflicts'), '', { timeout: 0 }); } catch { return; }
    try {
      await this.reload();
      if (this.disposed) return;
      await this.confirmConflicts(gerrit, project, cwd);
      const asked = new Set();
      while (!this.disposed) {
        // From the newest lists: a refresh can bring patchsets meanwhile.
        const due = this.conflictsDue(project).filter(item => !asked.has(`${item.number}/${item.ps}`)).slice(0, CONFLICTS_AT_ONCE), answers = new Map();
        if (!due.length) return;
        await Promise.all(due.map(async ({ number, ps }) => {
          asked.add(`${number}/${ps}`);
          const conflict = await this.conflicts(gerrit, number, ps, cwd, { signal: this.controller.signal }).catch(() => undefined);
          // Keep the last conflict, but never promote a change on an inconclusive answer.
          answers.set(number, typeof conflict === 'boolean' ? { ps, conflict, conflictAt: new Date(this.now()).toISOString() } : { ps, conflictUnknown: true });
        }));
        // A whole group can fail independently of the changes behind it.
        if (this.disposed) return;
        await this.save(project, saved => saved && { ...saved, progress: saved.progress.map(item => finish(withConflict(item, answers.get(item.number)))).sort(order.progress) });
        this.changed();
      }
    } finally { await release(); }
  }

  // The answers that still hold: nothing landed on the branch since. The rest
  // is left due, and so is everything when Gerrit does not tell what landed.
  async confirmConflicts(gerrit, project, cwd) {
    const old = this.conflictsDue(project).filter(item => !item.conflictUnknown && this.now() - Date.parse(item.conflictAt) < CONFLICT_MAX);
    if (!old.length) return;
    const branchAt = new Date(this.now()).toISOString();
    const landed = await this.landed(gerrit, project, Math.min(...old.map(conflictSeen)) - CLOCKS_APART, cwd, { signal: this.controller.signal }).catch(() => undefined);
    if (!landed || this.disposed) return;
    const holds = new Map(old.filter(item => !landed.some(({ branch, at }) => branch === item.branch && !(at < conflictSeen(item) - CLOCKS_APART))).map(item => [item.number, { ...item, branchAt }]));
    if (holds.size) await this.save(project, saved => saved && { ...saved, progress: saved.progress.map(item => withConflict(item, holds.get(item.number))) });
  }

  // Resolves once nothing is written any more, which can take as long as an answer.
  dispose() {
    this.disposed = true;
    this.controller.abort();
    return Promise.all([...this.pending.values(), ...this.checks.values()]);
  }

  // next: the entry to save, or what makes it from the newest saved one, whose
  // window may have refreshed the project since this one read it.
  async save(project, next) {
    const release = await fileLock(this.file, t('Gerrit reviews are busy in another VS Code window. Try again shortly.'));
    try {
      let projects = {};
      try { projects = JSON.parse(await fs.readFile(this.file, 'utf8'))?.projects || {}; } catch { /* Start a new file. */ }
      const entry = typeof next === 'function' ? next(restoreProject(projects[project])) : next;
      if (!entry) { await this.load(); return; }
      projects = Object.fromEntries(Object.entries({ ...projects, [project]: entry })
        .filter(([name, value]) => validProject(name) && iso(value?.refreshedAt))
        .sort(([, a], [, b]) => b.refreshedAt.localeCompare(a.refreshedAt)).slice(0, PROJECT_LIMIT));
      const temporary = `${this.file}.${crypto.randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, JSON.stringify({ version: 1, projects }), { mode: 0o600 });
        await fs.rename(temporary, this.file);
      } finally { await fs.unlink(temporary).catch(() => {}); }
      await this.load();
    } finally { await release(); }
  }

  // A review just published from this window: the change is in progress now,
  // without waiting for the next refresh.
  async markReviewed(project, number, patchset) {
    await this.save(project, saved => publishedReview(saved, number, patchset, new Date(this.now()).toISOString()));
    this.changed();
  }

  // Persist the attempt before sending so another window can see a lost reply.
  async markBuild(project, number, patchset, state = 'sent', at = new Date(this.now()).toISOString()) {
    let marked = false;
    await this.save(project, saved => {
      const current = saved && [...saved.waiting, ...saved.progress].find(item => item.number === number && item.ps === patchset);
      if (!current || (state === 'pending' && (this.disposed || !needsBuild(current, this.now())))) return;
      marked = true;
      return requestedBuild(saved, number, patchset, at, state);
    });
    this.changed();
    return marked;
  }
}

// What Gerrit says now about a change: its row in the lists, read at readAt,
// and the details read for a report at details.at. The newer patchset counts,
// for the same one the newer reading. Votes and CI stay with their patchset.
function latestState(item, readAt, details) {
  const listed = item && { build: item.build, tests: item.tests, failedTests: item.failedTests, votes: item.votes, voteThreshold: item.voteThreshold, replyAt: item.replyAt };
  if (!details) return listed || {};
  const read = { build: details.build, tests: details.tests, votes: details.votes };
  if (!item || details.ps > item.ps) return read;
  if (details.ps < item.ps || !(details.at > Date.parse(readAt))) return listed;
  // The details do not say these; the lists still do for the same patchset.
  return { ...read, voteThreshold: item.voteThreshold, replyAt: item.replyAt, ...(read.tests === 'failed' ? { failedTests: item.failedTests } : {}) };
}

function filters(saved) {
  const result = {};
  for (const [tab, keys] of Object.entries(FILTERS)) {
    const value = saved?.[tab];
    result[tab] = Array.isArray(value) ? [...new Set(value.filter(key => keys.includes(key)))] : [...DEFAULT_FILTERS[tab]];
  }
  return result;
}

// Whose changes each list of a project shows, by name; none chosen: everyone's.
function chosenAuthors(saved, project) {
  const own = saved && Object.hasOwn(saved, project) ? saved[project] : undefined;
  return Object.fromEntries(Object.keys(FILTERS).map(tab => [tab,
    [...new Set((Array.isArray(own?.[tab]) ? own[tab] : []).map(name => text(name, 200)).filter(Boolean))].slice(0, 100)]));
}

module.exports = { GerritQueue, classify, finish, ownerReply, aiReviews, gerritTime, refreshDashboard, readDiscussion, latestSnapshot, latestState, updateSince, filters, chosenAuthors,
  FILTERS, DEFAULT_FILTERS, PROGRESS, READY_VOTES, AUTO_REFRESH };
