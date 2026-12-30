'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { fileLock } = require('./file-lock');
const { signatureOf } = require('./signature');
const { t } = require('./l10n');

// Every window of this VS Code profile shares one record of the reviews it
// published to Gerrit. Entries are keyed by Gerrit project, change and
// patchset, never by folder: two clones of one project see the same record.
// Finished reviews not yet published are recorded too, with the folder of the
// window that holds them, until they are published or their history is cleared.
// A claim holds a patchset while its review is being sent, and after a send
// nobody confirmed, until the user has looked at Gerrit.
const LIMIT = 5000;
const READY_LIMIT = 2000;
const SETTLED_LIMIT = 1000;
// A send takes two minutes at most. An older one was cut off with its window.
const SENDING_LIMIT = 5 * 60 * 1000;
// Saved for a send that began and was not confirmed.
const UNCONFIRMED = new Set(['publishing', 'drafting', 'unknown']);
const RESULTS = ['posted', 'drafted', 'none'];
const SHA = /^[a-f0-9]{40,64}$/;
const RUN = /^[a-f0-9-]{36}$/;
const PROJECT = /^[\w.-]+(?:\/[\w.-]+)*$/;
const text = (value, max = 500) => typeof value === 'string' && value.trim() && !/[\x00-\x08\x0b-\x1f\x7f]/.test(value) ? value.trim().slice(0, max) : undefined;
const identity = entry => `${entry.project}#${entry.change}#${entry.patchset}`;
const patchIdentity = patch => identity({ project: patch.project, change: patch.number, patchset: patch.patchset });
const IDENTITY = /^[\w./-]{1,200}#[1-9]\d*#[1-9]\d*$/;
const iso = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(Date.parse(value)).toISOString() : undefined;
const readyIdentity = entry => `${entry.run}#${identity(entry)}`;

function clean(entry) {
  if (!entry || typeof entry !== 'object') return undefined;
  const project = text(entry.project, 200), postedAt = Date.parse(entry.postedAt);
  if (!project || !PROJECT.test(project) || project.split('/').some(part => part === '.' || part === '..') ||
      !Number.isSafeInteger(entry.change) || entry.change < 1 || !Number.isSafeInteger(entry.patchset) || entry.patchset < 1 ||
      !Number.isFinite(postedAt)) return undefined;
  const optional = { subject: text(entry.subject), owner: text(entry.owner, 200), branch: text(entry.branch, 200), signature: text(entry.signature, 200) };
  return { project, change: entry.change, patchset: entry.patchset,
    ...(SHA.test(entry.revision || '') ? { revision: entry.revision } : {}),
    ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)),
    ...(RUN.test(entry.run || '') ? { run: entry.run } : {}),
    postedAt: new Date(postedAt).toISOString() };
}

// One entry per change and patchset; the latest publication of a patchset wins.
function merge(entries, additions) {
  const merged = new Map(entries.map(entry => [identity(entry), entry]));
  for (const entry of additions.map(clean).filter(Boolean)) {
    const existing = merged.get(identity(entry));
    if (!existing || entry.postedAt >= existing.postedAt) merged.set(identity(entry), entry);
  }
  return [...merged.values()].sort((a, b) => b.postedAt.localeCompare(a.postedAt) || identity(a).localeCompare(identity(b))).slice(0, LIMIT);
}

function cleanReady(entry) {
  const base = clean({ ...entry, postedAt: entry?.completedAt });
  if (!base?.run) return undefined;
  const { postedAt, revision, owner, branch, signature, ...rest } = base;
  const folder = typeof entry.folder === 'string' && path.isAbsolute(entry.folder) && entry.folder.length <= 4096 &&
    !/[\x00-\x1f\x7f]/.test(entry.folder) ? entry.folder : undefined;
  return { ...rest, ...(folder ? { folder } : {}), completedAt: postedAt };
}

// Unpublished reviews of patchsets nobody has published yet, newest first.
function mergeReady(entries, additions, publications, forget = []) {
  const gone = new Set(forget), posted = new Set(publications.map(identity));
  const merged = new Map(entries.filter(entry => !gone.has(entry.run)).map(entry => [readyIdentity(entry), entry]));
  for (const entry of additions.map(cleanReady).filter(Boolean)) merged.set(readyIdentity(entry), entry);
  return [...merged.values()].filter(entry => !posted.has(identity(entry)))
    .sort((a, b) => b.completedAt.localeCompare(a.completedAt) || readyIdentity(a).localeCompare(readyIdentity(b))).slice(0, READY_LIMIT);
}

// The Gerrit patches a run published: those whose publication was confirmed.
function fromRun(run) {
  if (!run || !Array.isArray(run.gerritPatches)) return [];
  return run.gerritPatches.flatMap(patch => {
    const saved = run.publications?.[patch.id];
    if (saved?.status !== 'posted') return [];
    const result = run.results?.find(entry => (entry.target || entry.sha) === patch.id);
    return [{ project: patch.project, change: patch.number, patchset: patch.patchset, revision: patch.revision || result?.sha,
      subject: patch.subject, owner: patch.owner, branch: patch.branch, signature: signatureOf(run, result), run: run.id, postedAt: saved.updatedAt }];
  });
}

// Patches a finished run reviewed without publishing them yet.
function readyFromRun(run) {
  if (!run || !Array.isArray(run.gerritPatches) || ['running', 'cancelling'].includes(run.status)) return [];
  return run.gerritPatches.flatMap(patch => {
    const status = run.publications?.[patch.id]?.status;
    if (status && status !== 'error') return [];
    const result = run.results?.find(entry => (entry.target || entry.sha) === patch.id);
    if (!['clean', 'findings'].includes(result?.status)) return [];
    return [{ project: patch.project, change: patch.number, patchset: patch.patchset, subject: patch.subject,
      run: run.id, folder: run.repo, completedAt: run.finishedAt || run.startedAt }];
  });
}

// The sends of a run nobody confirmed: Gerrit may have taken them.
function attempts(run) {
  if (!run || !Array.isArray(run.gerritPatches)) return [];
  return run.gerritPatches.flatMap(patch => {
    const saved = run.publications?.[patch.id], key = patchIdentity(patch);
    return UNCONFIRMED.has(saved?.status) && IDENTITY.test(key) ? [[key, { run: run.id, at: iso(saved.updatedAt) || new Date(0).toISOString(), ...(saved.draft ? { draft: true } : {}) }]] : [];
  });
}

function cleanClaim(value) {
  // A bare token is a claim of an earlier build, which said nothing else.
  if (typeof value === 'string') return RUN.test(value) ? { token: value, state: 'unknown', at: new Date(0).toISOString() } : undefined;
  if (!RUN.test(value?.token || '') || !['sending', 'unknown'].includes(value.state)) return undefined;
  return { token: value.token, state: value.state, at: iso(value.at) || new Date(0).toISOString(), ...(RUN.test(value.run || '') ? { run: value.run } : {}), ...(value.draft === true ? { draft: true } : {}) };
}

const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
function pairs(value, read) {
  const valid = new Map();
  for (const [key, item] of Object.entries(value || {})) {
    const entry = IDENTITY.test(key) && read(item);
    if (!entry) throw new Error('Invalid publication record.');
    valid.set(key, entry);
  }
  return valid;
}
const cleanSettled = value => iso(value?.at) && RESULTS.includes(value.result) ? { at: iso(value.at), result: value.result } : undefined;
const nothing = () => ({ publications: [], reviews: [], claims: new Map(), settled: new Map() });

// Throws when the data is not a registry. Reading it as an empty one would
// drop the claims and permit every review to be sent again.
function parse(data) {
  if (!object(data) || !Array.isArray(data.publications) || [data.claims, data.settled].some(value => value !== undefined && !object(value))) throw new Error('Not a registry.');
  if (data.publications.some(item => !clean(item))) throw new Error('Invalid publication.');
  const publications = merge([], data.publications);
  return { publications, reviews: mergeReady([], Array.isArray(data.reviews) ? data.reviews : [], publications),
    claims: pairs(data.claims, cleanClaim), settled: pairs(data.settled, cleanSettled) };
}

// What a damaged file still says. Publications are flat objects. A patchset
// named as a key had a claim, however little of it is left, or was settled.
function salvage(source) {
  const found = nothing(), publications = [];
  for (const [part] of source.matchAll(/\{(?:[^{}"\\]|"(?:[^"\\]|\\.)*")*\}/g)) {
    try { publications.push(JSON.parse(part)); } catch { /* This one is lost; its run may still know it. */ }
  }
  found.publications = merge([], publications);
  for (const [, key, result] of source.matchAll(/(?<!\\)"([\w./-]{1,200}#[1-9]\d*#[1-9]\d*)"\s*:\s*(?:\{[^{}]*"result"\s*:\s*"(\w+)"[^{}]*\})?/g)) {
    if (!result) found.claims.set(key, { token: crypto.randomUUID(), state: 'unknown', at: new Date(0).toISOString() });
  }
  return found;
}

const claimState = claim => !claim ? undefined : claim.state === 'sending' && Date.now() - Date.parse(claim.at) < SENDING_LIMIT ? 'sending' : 'unknown';

class PublicationRegistry {
  constructor({ file, workspaceStorage, extensionId }) {
    Object.assign(this, { file, workspaceStorage, extensionId });
    this.adopt(nothing());
    this.queue = Promise.resolve();
    this.version = undefined;
  }

  adopt({ publications, reviews, claims, settled }) {
    Object.assign(this, { entries: publications, reviews, claims, settled, damaged: false });
  }

  // The runs every workspace saved: publications made before this registry
  // existed, and finished reviews waiting to be published.
  async archive() {
    if (!this.workspaceStorage || !this.extensionId) return [];
    const found = [];
    for (const workspace of await fs.readdir(this.workspaceStorage, { withFileTypes: true }).catch(() => [])) {
      if (!workspace.isDirectory() || !/^[a-f0-9]{32}$/.test(workspace.name)) continue;
      const directory = path.join(this.workspaceStorage, workspace.name, this.extensionId, 'runs');
      for (const entry of await fs.readdir(directory, { withFileTypes: true }).catch(() => [])) {
        if (!entry.isDirectory() || !RUN.test(entry.name)) continue;
        try {
          const file = path.join(directory, entry.name, 'run.json');
          const stat = await fs.lstat(file);
          if (!stat.isFile() || stat.size > 16 * 1024 * 1024) continue;
          const { log, ...run } = JSON.parse(await fs.readFile(file, 'utf8'));
          if (run.id === entry.name) found.push({ run, file });
        } catch { /* One unreadable run must not hide the others. */ }
      }
    }
    return found;
  }

  // Unpublished reviews are rebuilt from the runs on disk, so a deleted run
  // or one published outside this registry does not linger.
  async initialize(runs = [], { restore = false } = {}) {
    const archived = await this.archive(), all = [...archived.map(entry => entry.run), ...runs];
    // A window may finish its send while the archive is read. Its run says so
    // before the claim goes, so what counts is read again under the lock.
    const unconfirmed = async () => {
      const found = [...runs].flatMap(attempts);
      for (const { run, file } of archived) {
        if (attempts(run).length) found.push(...await fs.readFile(file, 'utf8').then(saved => attempts(JSON.parse(saved)), () => attempts(run)));
      }
      return found;
    };
    return this.transaction({ publications: all.flatMap(fromRun), ready: all.flatMap(readyFromRun), replaceReady: true, unconfirmed, restore });
  }

  // Keeps the damaged file beside a new one with everything it still says and
  // every saved run knows. Returns the name of the copy.
  restore(runs) { return this.initialize(runs, { restore: true }); }

  // Check and reserve the patchset in the same short transaction. A different
  // window can keep working on other patchsets while Gerrit is responding.
  reserve(patch, { run, draft = false } = {}) {
    return this.transaction({ reserve: { key: patchIdentity(patch), run, draft } });
  }

  // Commit the publication and release its reservation atomically. After an
  // uncertain response the reservation stays: another window must not retry.
  record(run, reservation, { uncertain = false } = {}) {
    return this.transaction({ publications: fromRun(run), ready: readyFromRun(run),
      forget: run ? [run.id] : [], ...(uncertain ? { keep: reservation?.token, sent: new Map(attempts(run)) } : { releaseToken: reservation?.token }) });
  }

  // What the user found in Gerrit after a send nobody confirmed: the review
  // ('posted'), its private drafts ('drafted') or nothing ('none').
  settle(patch, result, entry = {}) {
    return this.transaction({ settle: { key: patchIdentity(patch), result,
      entry: { project: patch.project, change: patch.number, patchset: patch.patchset, revision: patch.revision, subject: patch.subject, owner: patch.owner, branch: patch.branch, ...entry } } });
  }

  // Reviews whose history was cleared in this window.
  forget(runs) { return this.transaction({ forget: [...runs] }); }

  transaction(changes = []) {
    const { publications: additions = [], ready = [], forget = [], replaceReady = false, reserve, releaseToken, keep, sent, settle, unconfirmed, restore = false } =
      Array.isArray(changes) ? { publications: changes } : changes;
    const operation = this.queue.catch(() => {}).then(async () => {
      const release = await fileLock(this.file, 'Published reviews are busy in another VS Code window. Try again shortly.');
      try {
        let saved = nothing(), copy;
        const source = await fs.readFile(this.file, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; });
        if (source !== undefined) {
          try { saved = parse(JSON.parse(source)); }
          catch {
            this.damaged = true;
            if (!restore) throw Object.assign(new Error(t('The record of published reviews is damaged, so nothing is published: a review could be sent twice. Restore it first.')), { damaged: true });
            copy = `${this.file.replace(/\.json$/, '')}.damaged-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
            await fs.copyFile(this.file, copy, constants.COPYFILE_EXCL);
            saved = salvage(source);
          }
        }
        const claims = new Map([...saved.claims].filter(([, claim]) => claim.token !== releaseToken)), settled = new Map(saved.settled);
        for (const [key, claim] of claims) if (keep && claim.token === keep) claims.set(key, { ...claim, ...sent.get(key), state: 'unknown' });
        for (const [key, { run, at, draft }] of await unconfirmed?.() || []) {
          if (claims.has(key) || settled.get(key)?.at >= at) continue;
          claims.set(key, { token: crypto.randomUUID(), state: 'unknown', at, ...(run ? { run } : {}), ...(draft ? { draft } : {}) });
        }
        const posted = [...additions];
        if (settle) {
          const claim = claims.get(settle.key);
          if (claimState(claim) === 'sending') throw new Error(t('This patchset may still be on its way to Gerrit. Try again in a few minutes.'));
          claims.delete(settle.key);
          settled.set(settle.key, { at: new Date().toISOString(), result: settle.result });
          if (settle.result === 'posted') posted.push(settle.entry);
        }
        const merged = merge(saved.publications, posted);
        const reviews = mergeReady(replaceReady ? [] : saved.reviews, ready, merged, forget);
        for (const entry of merged) claims.delete(identity(entry));
        let result = copy;
        if (reserve) {
          const earlier = merged.find(entry => identity(entry) === reserve.key), claim = claims.get(reserve.key);
          if (earlier) result = { earlier };
          else if (claim) result = { busy: true, uncertain: claimState(claim) === 'unknown' };
          else {
            result = { token: crypto.randomUUID() };
            claims.set(reserve.key, { token: result.token, state: 'sending', at: new Date().toISOString(), ...(RUN.test(reserve.run || '') ? { run: reserve.run } : {}), ...(reserve.draft ? { draft: true } : {}) });
          }
        }
        const kept = new Map([...settled].sort(([, a], [, b]) => b.at.localeCompare(a.at)).slice(0, SETTLED_LIMIT));
        const next = { publications: merged, reviews, claims, settled: kept };
        const written = value => JSON.stringify({ version: 1, publications: value.publications, reviews: value.reviews, claims: Object.fromEntries(value.claims), settled: Object.fromEntries(value.settled) });
        if (copy || source === undefined || written(next) !== written(saved)) {
          const temporary = `${this.file}.${crypto.randomUUID()}.tmp`;
          try {
            await fs.writeFile(temporary, written(next), { mode: 0o600 });
            await fs.rename(temporary, this.file);
          } finally { await fs.unlink(temporary).catch(() => {}); }
        }
        this.adopt(next);
        this.version = (await fs.stat(this.file).catch(() => null))?.mtimeMs;
        return result;
      } finally { await release(); }
    });
    this.queue = operation;
    return operation;
  }

  // Picks up publications from other windows. Writes replace the file by
  // rename, so a read without the lock always sees a whole file.
  async refresh() {
    const stat = await fs.stat(this.file).catch(() => null);
    if (!stat || stat.mtimeMs === this.version) return false;
    const source = await fs.readFile(this.file, 'utf8').catch(() => undefined);
    if (source === undefined) return false;
    try { this.adopt(parse(JSON.parse(source))); } catch { this.damaged = true; }
    this.version = stat.mtimeMs;
    return true;
  }

  // Who holds a patchset that is not published: a send in progress
  // ('sending'), or one that ended without an answer ('unknown').
  claim(patch) {
    const claim = this.claims.get(patchIdentity(patch));
    return claim && { ...claim, state: claimState(claim) };
  }

  // What the user found in Gerrit for a send that began before.
  settledSince(patch, at) {
    const settled = this.settled.get(patchIdentity(patch));
    return settled && settled.at >= (iso(at) || '') ? settled : undefined;
  }

  find(project, change, patchset) {
    return this.entries.find(entry => entry.project === project && entry.change === change && entry.patchset === patchset);
  }

  forProject(project) { return this.entries.filter(entry => entry.project === project); }

  // Finished, unpublished reviews of one patchset, from any window.
  ready(project, change, patchset) {
    return this.reviews.filter(entry => entry.project === project && entry.change === change && entry.patchset === patchset);
  }
}

module.exports = { PublicationRegistry, UNCONFIRMED, fromRun, readyFromRun, merge, mergeReady, clean };
