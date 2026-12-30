'use strict';

const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const { fileLock } = require('./file-lock');
const { runGerrit } = require('./gerrit-cli');

// The Gerrit change of each local commit, found by its Change-Id, for the
// link icon in Local commits. Results are shared by all windows: a merged
// change never changes again, open and missing ones are checked again later.
const ORIGIN = 'https://review.whamcloud.com';
const CHANGE_ID = /^I[0-9a-f]{40}$/;
const SHA = /^[0-9a-f]{40,64}$/;
const PROJECT = /^[\w.-]+(?:\/[\w.-]+)*$/;
const validProject = name => typeof name === 'string' && name.length <= 200 && PROJECT.test(name) && !name.split('/').some(part => part === '.' || part === '..');
const FRESH = 5 * 60 * 1000;
const LIMIT = 3000;
// More changes with one Change-Id in one project than that is no backport.
const CHANGES = 20;
const STATUSES = ['NEW', 'MERGED', 'ABANDONED'];
// Entries written by this version carry it. Older ones are looked up again:
// they called a change missing when its Change-Id was on several branches, or
// did not say when a change was closed.
const FORMAT = 4;

// The JSON a command prints. Its own diagnostics never get out: they can contain credentials.
async function readJson(binary, args, cwd, options, { failed, invalid }) {
  const stdout = await runGerrit(binary, args, cwd, options).catch(error => { throw error.configuration ? error : new Error(failed); });
  try { return JSON.parse(stdout); } catch { throw new Error(invalid); }
}

const readChange = (binary, id, cwd, { timeout = 30000, signal } = {}) => readJson(binary, ['info', id], cwd, { timeout, signal },
  { failed: 'Could not read the Gerrit change.', invalid: 'Gerrit CLI returned invalid change details.' });

async function search(binary, limit, query, cwd, options) {
  const invalid = 'Gerrit CLI returned an invalid search result.';
  const data = await readJson(binary, ['search', '--limit', String(limit), query], cwd, options, { failed: 'Could not search Gerrit.', invalid });
  if (!Array.isArray(data?.changes)) throw new Error(invalid);
  return data.changes;
}

// Gerrit writes times in UTC without saying so: 2026-01-02 03:04:05.000000000.
const gerritTime = value => typeof value === 'string' && Date.parse(`${value.slice(0, 19).replace(' ', 'T')}Z`) || undefined;

// The changes with a Change-Id in one project, one per branch. `gerrit info`
// is no help here: it takes project~branch~Change-Id, but looks only at the
// Change-Id and refuses one that a backport shares with its original.
async function findChanges(binary, project, changeId, cwd, { timeout = 30000 } = {}) {
  const changes = await search(binary, CHANGES, `change:${changeId} project:${project}`, cwd, { timeout });
  return changes.filter(change => change?.project === project).map(change => {
    const closedAt = change.status === 'NEW' ? undefined : gerritTime(change.submitted || change.updated);
    return { number: Number(change.number), status: change.status, ...(closedAt ? { closedAt } : {}) };
  });
}

// Which of the changes with a commit's Change-Id is the commit's own: the one
// that holds this very commit, else the one on a branch the commit can be meant
// for. Between several of those an open one, then not a snapshot of the other
// branch (b_es7_0-beta), then the newest. undefined: none. null: cannot tell.
const snapshot = (name, of) => name !== of && !!name?.startsWith(of) && /^[^A-Za-z0-9]/.test(name.slice(of.length));
function ownChange(changes, commit) {
  const branches = commit.branches?.length ? commit.branches : undefined;
  const same = change => change.revision === commit.sha, meant = change => !!branches?.includes(change.branch);
  const found = changes.filter(change => same(change) || !branches || meant(change));
  if (!branches && found.length > 1 && !found.some(same)) return null;
  const rank = change => [same(change), meant(change), change.status === 'NEW', !branches?.some(other => snapshot(change.branch, other)), change.number].map(Number);
  return found.map(change => ({ change, rank: rank(change) }))
    .sort((a, b) => { const i = a.rank.findIndex((value, at) => value !== b.rank[at]); return i < 0 ? 0 : b.rank[i] - a.rank[i]; })[0]?.change;
}

function entryFrom(data, changeId, project) {
  const number = Number(data?.change_number), ps = Number(data?.current_patchset);
  if (!Number.isSafeInteger(number) || number < 1 || data.change_id !== changeId || data.project !== project) return undefined;
  return { number, status: STATUSES.includes(data.status) ? data.status : 'NEW', ...(Number.isSafeInteger(ps) && ps > 0 ? { ps } : {}),
    ...(SHA.test(data.current_revision || '') ? { revision: data.current_revision } : {}),
    ...(typeof data.branch === 'string' && data.branch.length <= 200 && !/[\x00-\x1f\x7f]/.test(data.branch) ? { branch: data.branch } : {}),
    // gerrit-cli 0.2.45+: false when the current patchset no longer merges (Merge Conflict).
    ...(typeof data.mergeable === 'boolean' ? { mergeable: data.mergeable } : {}) };
}

function cleanChange(change) {
  if (!Number.isSafeInteger(change?.number) || change.number < 1 || !STATUSES.includes(change.status)) return undefined;
  return { number: change.number, status: change.status, ...(Number.isSafeInteger(change.ps) && change.ps > 0 ? { ps: change.ps } : {}),
    ...(SHA.test(change.revision || '') ? { revision: change.revision } : {}),
    ...(typeof change.branch === 'string' && change.branch.length <= 200 && !/[\x00-\x1f\x7f]/.test(change.branch) ? { branch: change.branch } : {}),
    ...(typeof change.mergeable === 'boolean' ? { mergeable: change.mergeable } : {}),
    ...(change.status !== 'NEW' && Number.isSafeInteger(change.closedAt) && change.closedAt > 0 ? { closedAt: change.closedAt } : {}) };
}
function clean(entry) {
  if (!Number.isFinite(entry?.checkedAt) || entry.format !== FORMAT || !Array.isArray(entry.changes) || entry.changes.length > CHANGES) return undefined;
  const changes = entry.changes.map(cleanChange);
  return changes.every(Boolean) ? { changes, checkedAt: entry.checkedAt, format: FORMAT } : undefined;
}

async function mapLimit(items, limit, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  }));
}

class GerritLinks {
  constructor({ file, findGerrit, changed = () => {}, search = findChanges, read = readChange, now = Date.now }) {
    Object.assign(this, { file, findGerrit, changed, search, read, now });
    this.entries = new Map();
    this.pending = new Set();
    // An abandoned change can be restored. Only trust a recent successful
    // search in this window for deletion, never a cached answer on its own.
    this.confirmed = new Map();
    this.retryAt = new Map();
    this.version = undefined;
  }

  key(project, changeId) { return `${project}\n${changeId}`; }

  async load() {
    const stat = await fs.stat(this.file).catch(() => null);
    if (!stat) return;
    let data;
    try { data = JSON.parse(await fs.readFile(this.file, 'utf8')); } catch { return; }
    const entries = new Map();
    for (const [key, value] of Object.entries(data?.changes && typeof data.changes === 'object' ? data.changes : {})) {
      const [project, changeId] = key.split('\n');
      const entry = validProject(project) && CHANGE_ID.test(changeId || '') && clean(value);
      if (entry) entries.set(key, entry);
    }
    // Keep failed lookups of this window: they are not saved.
    for (const [key, entry] of this.entries) if (entry.error && !entries.has(key)) entries.set(key, entry);
    this.entries = entries; this.version = stat.mtimeMs;
  }

  async reload() {
    const stat = await fs.stat(this.file).catch(() => null);
    if (!stat || stat.mtimeMs === this.version) return false;
    await this.load();
    return true;
  }

  // What the link icon of one commit shows. commit.branches: the branches it can
  // be meant for (holdingBranches), when known.
  view(project, commit) {
    if (!project) return { state: 'none', reason: 'project' };
    if (!commit.changeId) return { state: 'none', reason: 'changeId' };
    const key = this.key(project, commit.changeId), entry = this.entries.get(key);
    if (!entry || entry.error) return { state: this.pending.has(key) ? 'checking' : 'unknown' };
    const change = ownChange(entry.changes, commit);
    if (change === null) return { state: 'unknown' };
    if (!change) return { state: 'none', reason: 'missing' };
    const state = change.status === 'MERGED' ? 'merged' : change.status === 'ABANDONED' ? 'abandoned' :
      change.revision === commit.sha ? 'current' : 'outdated';
    return { state, number: change.number, ...(change.ps ? { ps: change.ps } : {}), ...(change.revision ? { revision: change.revision } : {}),
      ...(change.branch ? { branch: change.branch } : {}), ...(change.status === 'NEW' && change.mergeable === false ? { conflict: true } : {}) };
  }

  // Whether the change of a reviewed commit is closed: 'merged', 'abandoned' or
  // undefined. Only a change that is the commit's own counts: a backport keeps
  // the Change-Id of a change that landed elsewhere. So it holds this very
  // commit, or is on the branch the commit was made for (commit.target), or on
  // the only one it can be meant for (commit.branches). The branch of a release
  // stays where the commit started while its main branch moves on, so a snapshot
  // of the branch of the change counts as that branch, for a commit made before
  // the change closed. A newer one is new work, such as a port to the release.
  // With several other branches left, nobody knows: undefined.
  closed(project, commit) {
    const entry = commit.changeId && this.entries.get(this.key(project, commit.changeId));
    const { target, branches: held = [], committedAt } = commit;
    const branches = target ? [target, ...held.filter(name => snapshot(target, name))] : held;
    const change = entry && !entry.error ? ownChange(entry.changes, { ...commit, branches }) : undefined;
    const state = { MERGED: 'merged', ABANDONED: 'abandoned' }[change?.status];
    if (!state) return undefined;
    if (state === 'abandoned') {
      const key = this.key(project, commit.changeId);
      if (this.pending.has(key) || this.confirmed.get(key) !== entry.checkedAt || this.now() - entry.checkedAt >= FRESH) return undefined;
    }
    const meant = target ? [target] : held;
    // A matching SHA on a different branch can identify the change for a
    // link, but it does not authorize deleting this branch's review.
    if (meant.length === 1 && meant[0] === change.branch) return state;
    if (change.revision === commit.sha && meant.includes(change.branch) &&
        meant.every(name => name === change.branch || snapshot(name, change.branch))) return state;
    return meant.length && meant.every(name => name === change.branch || snapshot(name, change.branch)) && committedAt < change.closedAt ? state : undefined;
  }

  // age: how old an answer about an open or missing change may be.
  stale(project, commit, age = FRESH) {
    if (!commit.changeId) return false;
    const key = this.key(project, commit.changeId), entry = this.entries.get(key);
    if (this.pending.has(key) || this.now() < this.retryAt.get(key)) return false;
    if (!entry) return true;
    const status = !entry.error && ownChange(entry.changes, commit)?.status;
    if (status === 'MERGED') return false;
    if (status === 'ABANDONED' && this.confirmed.get(key) !== entry.checkedAt) return true;
    return this.now() - entry.checkedAt >= (entry.error || status === 'ABANDONED' ? FRESH : age);
  }

  // Every change with the Change-Id, with its patchset and commit. A closed one
  // is read once.
  async lookup(binary, project, changeId, cwd) {
    const known = this.entries.get(this.key(project, changeId))?.changes || [], changes = [];
    for (const { number, status, closedAt } of await this.search(binary, project, changeId, cwd)) {
      const old = known.find(change => change.number === number && change.status === status && status !== 'NEW');
      const change = old || entryFrom(await this.read(binary, `${ORIGIN}/${number}`, cwd), changeId, project);
      if (change?.number !== number) throw new Error('Gerrit CLI returned another change.');
      changes.push(closedAt ? { closedAt, ...change } : change);
    }
    return changes;
  }

  // Looks up the commits not known yet, or known as open or missing for a while.
  async check(project, commits, cwd) {
    if (!validProject(project)) return;
    const todo = [...new Map(commits.filter(commit => this.stale(project, commit)).map(commit => [commit.changeId, commit])).values()];
    if (!todo.length) return;
    for (const commit of todo) this.pending.add(this.key(project, commit.changeId));
    this.changed();
    try {
      const binary = await this.findGerrit().catch(() => undefined);
      if (!binary) return;
      await mapLimit(todo, 4, async commit => {
        const key = this.key(project, commit.changeId), checkedAt = this.now();
        let entry;
        // Only an answer without changes means that Gerrit has none.
        try { entry = { changes: await this.lookup(binary, project, commit.changeId, cwd), checkedAt, format: FORMAT }; }
        catch { entry = { error: true, checkedAt }; }
        if (entry.error) this.retryAt.set(key, checkedAt + FRESH);
        else this.retryAt.delete(key);
        if (entry.changes?.some(change => change.status === 'ABANDONED')) this.confirmed.set(key, checkedAt);
        else this.confirmed.delete(key);
        this.entries.set(key, entry);
        this.pending.delete(key);
      });
      await this.save();
    } finally {
      for (const commit of todo) this.pending.delete(this.key(project, commit.changeId));
      this.changed();
    }
  }

  async save() {
    const release = await fileLock(this.file, 'Gerrit links are busy in another VS Code window. Try again shortly.');
    try {
      let saved = {};
      try { saved = JSON.parse(await fs.readFile(this.file, 'utf8'))?.changes || {}; } catch { /* Start a new file. */ }
      const merged = new Map(Object.entries(saved).map(([key, value]) => [key, clean(value)]).filter(([, value]) => value));
      for (const [key, entry] of this.entries) {
        const value = clean(entry), old = merged.get(key);
        if (value && (!old || value.checkedAt >= old.checkedAt)) merged.set(key, value);
      }
      const changes = Object.fromEntries([...merged].sort(([, a], [, b]) => b.checkedAt - a.checkedAt).slice(0, LIMIT));
      const temporary = `${this.file}.${crypto.randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, JSON.stringify({ version: 1, changes }), { mode: 0o600 });
        await fs.rename(temporary, this.file);
      } finally { await fs.unlink(temporary).catch(() => {}); }
      await this.load();
    } finally { await release(); }
  }
}

const text = (value, max = 200) => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, max) : '';
// What Reports & History shows about a change: current patchset, CI and
// Code-Review votes, from `gerrit info`.
function changeDetails(data, number) {
  const ps = Number(data?.current_patchset);
  if (Number(data?.change_number) !== number || !Number.isSafeInteger(ps) || ps < 1) return undefined;
  const jenkins = String(data.jenkins_build?.status || '').toUpperCase();
  const build = jenkins === 'SUCCESS' ? 'passed' : /FAIL|ABORT|UNSTABLE/.test(jenkins) ? 'failed' : jenkins ? 'running' : 'none';
  const maloo = Number(data.ci?.maloo_vote);
  const tests = maloo > 0 ? 'passed' : maloo < 0 ? 'failed' : build === 'passed' ? 'running' : 'none';
  const owner = text(data.owner);
  const votes = (Array.isArray(data.reviewers) ? data.reviewers : []).map(reviewer => ({ name: text(reviewer?.name),
    value: Number(String(reviewer?.approvals?.['Code-Review'] ?? '').trim()) }))
    .filter(vote => vote.name && vote.name !== owner && Number.isInteger(vote.value) && vote.value !== 0).slice(0, 20)
    .map(vote => ({ ...vote, value: Math.max(-2, Math.min(2, vote.value)) }));
  return { number, ps, status: STATUSES.includes(data.status) ? data.status : 'NEW', owner, build, tests, votes,
    ...(SHA.test(data.current_revision || '') ? { revision: data.current_revision } : {}),
    ...(typeof data.branch === 'string' && data.branch.length <= 200 ? { branch: text(data.branch) } : {}),
    ...(typeof data.mergeable === 'boolean' ? { mergeable: data.mergeable } : {}) };
}

// Whether a patchset conflicts with its branch itself. Gerrit tries a change
// without its parents, so `mergeable` is also false for a patch that only has to
// wait for the open ones below it. Gerrit names related changes from the top of
// the series down, so those after the change are the ones it builds on.
async function branchConflict(binary, number, ps, cwd, { timeout = 30000, signal } = {}) {
  const url = `${ORIGIN}/${number}`, details = changeDetails(await readChange(binary, url, cwd, { timeout, signal }), number);
  if (details?.ps !== ps || details.status !== 'NEW' || details.mergeable === undefined) return undefined;
  if (details.mergeable) return false;
  const invalid = 'Gerrit CLI returned invalid related changes.';
  const { series } = await readJson(binary, ['related', url], cwd, { timeout, signal }, { failed: 'Could not read the related changes.', invalid });
  const at = Array.isArray(series) ? series.findIndex(entry => Number(entry?.change_number) === number) : undefined;
  if (at === undefined || at < 0 && series.length) throw new Error(invalid);
  return !series.slice(at + 1).some(entry => entry?.status === 'NEW');
}

// What landed in a project since a time, on all its branches in one search:
// { branch, at }. More than one answer holds is an error: some would be missing.
const LANDED = 200;
async function landedSince(binary, project, since, cwd, { timeout = 30000, signal } = {}) {
  const time = new Date(since).toISOString().slice(0, 19).replace('T', ' ');
  const changes = await search(binary, LANDED, `status:merged project:${project} mergedafter:"${time}"`, cwd, { timeout, signal });
  if (changes.length >= LANDED) throw new Error('Too many changes landed.');
  return changes.map(change => ({ branch: text(change?.branch), at: gerritTime(change?.submitted) }));
}

// The files a newer patchset changed, from `gerrit diff <change> A B`.
async function readPatchsetFiles(binary, number, from, to, cwd, { timeout = 30000 } = {}) {
  const invalid = 'Gerrit CLI returned an invalid patchset comparison.';
  const data = await readJson(binary, ['diff', `${ORIGIN}/${number}`, String(from), String(to)], cwd, { timeout, maxBuffer: 32 * 1024 * 1024 },
    { failed: 'Could not compare the patchsets.', invalid });
  if (!Array.isArray(data?.files)) throw new Error(invalid);
  return [...new Set(data.files.flatMap(file => [file?.path, file?.old_path].filter(item => typeof item === 'string' && item && item.length <= 4096)))];
}

// The status of many changes in one `gerrit search`: NEW, MERGED or
// ABANDONED, and MISSING for a change the search did not return, such as a
// private one this account cannot see. Changes do not vanish from Gerrit, so
// MISSING only means unknown.
async function searchChanges(binary, numbers, cwd, { timeout = 60000 } = {}) {
  const wanted = [...new Set(numbers)].filter(number => Number.isSafeInteger(number) && number > 0);
  const statuses = new Map(wanted.map(number => [number, 'MISSING']));
  if (!wanted.length) return statuses;
  for (const change of await search(binary, wanted.length, wanted.map(number => `change:${number}`).join(' OR '), cwd, { timeout, maxBuffer: 8 * 1024 * 1024 })) {
    const number = Number(change?.number);
    if (statuses.has(number)) statuses.set(number, STATUSES.includes(change.status) ? change.status : 'NEW');
  }
  return statuses;
}

module.exports = { GerritLinks, readChange, findChanges, ownChange, entryFrom, changeDetails, branchConflict, landedSince, readPatchsetFiles, searchChanges, FRESH };
