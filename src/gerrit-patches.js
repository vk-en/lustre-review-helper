'use strict';

const { runGerrit } = require('./gerrit-cli');
const { verifyPatchProjects } = require('./gerrit-project');
const { t } = require('./l10n');

const ORIGIN = 'https://review.whamcloud.com';
const urlError = () => new Error(t('Enter a Gerrit change URL on {origin}.', { origin: ORIGIN }));

function changeUrl(value) {
  if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x1f\x7f\\]/.test(value)) throw urlError();
  let url;
  try { url = new URL(value.trim()); } catch { throw urlError(); }
  if (url.origin !== ORIGIN || url.username || url.password) throw urlError();
  // Project links may omit /c/. Short /number and legacy /#/c/number links also occur.
  const route = url.pathname === '/' && url.hash.startsWith('#/c/') ? url.hash.slice(1) : url.pathname;
  const match = route.match(/^\/(?:c\/|(?:[^/]+\/)+\+\/)?([1-9]\d*)(?:\/([1-9]\d*)(?:\/.*)?)?\/?$/);
  const number = Number(match?.[1]), patchset = match?.[2] ? Number(match[2]) : undefined;
  if (!Number.isSafeInteger(number) || number <= 0 || (patchset !== undefined && !Number.isSafeInteger(patchset))) throw urlError();
  return { number, patchset, url: `${ORIGIN}/${number}${patchset ? `/${patchset}` : ''}` };
}

function patchInfo(data, target) {
  if (data?.change_number !== target.number || typeof data.subject !== 'string' || !data.subject.trim() ||
      !Number.isSafeInteger(data.current_patchset) || data.current_patchset < 1) {
    throw new Error(t('Gerrit CLI returned incomplete or unexpected patch details. Update gerrit-cli and try again.'));
  }
  const patchset = target.patchset || data.current_patchset;
  if (patchset !== data.current_patchset && (!Array.isArray(data.patchsets) || !data.patchsets.some(p => p.number === patchset))) {
    throw new Error(t('Patchset {ps} does not exist for change #{number}.', { ps: patchset, number: target.number }));
  }
  return { number: target.number, url: `${ORIGIN}/${target.number}/${patchset}`, patchset,
    subject: data.subject, owner: typeof data.owner === 'string' ? data.owner : '',
    project: typeof data.project === 'string' ? data.project : '', branch: typeof data.branch === 'string' ? data.branch : '',
    revision: patchset === data.current_patchset && /^[a-f0-9]{40,64}$/i.test(data.current_revision || '') ? data.current_revision : undefined };
}

async function readPatch(binary, input, cwd, { signal, timeout = 30000 } = {}) {
  const target = changeUrl(input);
  let stdout;
  try { stdout = await runGerrit(binary, ['info', `${ORIGIN}/${target.number}`], cwd, { signal, timeout }); }
  catch (error) {
    throw new Error(error.configuration ? error.message : error.name === 'AbortError' ? t('Reading the Gerrit patch was cancelled.') : error.killed ?
      t('Reading the Gerrit patch timed out. Check your connection or VPN and retry.') :
      ({ 2: t('Gerrit authentication failed. Check the Gerrit CLI account in AI Settings.'),
        3: t('Patch not found or not accessible to your Gerrit account.'),
        4: t('Gerrit CLI could not read this change. Check the URL and CLI version.'),
        5: t('Cannot reach Gerrit. Check your connection or VPN and retry.') })[error.code] ||
      t('Could not read the patch. Check the URL, Gerrit access and CLI installation in AI Settings.'));
  }
  try { return patchInfo(JSON.parse(stdout), target); }
  catch (e) { throw new Error(e instanceof SyntaxError ? t('Gerrit CLI returned invalid JSON. Update gerrit-cli and retry.') : e.message); }
}

class GerritPatches {
  constructor({ find, cwd, changed, read = readPatch, outdated = () => {} }) {
    Object.assign(this, { find, cwd, changed, read, outdated });
    this.items = [];
    // This is a preparation queue, not history. Never restore it on activation.
    this.generation = 0;
    this.pending = false; this.message = ''; this.error = false;
    // Changes ticked in Waiting Review or In progress, read in parallel.
    this.adding = new Set();
    // Additions still being read. Each ends with its error, if it has one.
    this.work = new Set();
    this.abort = new AbortController();
  }
  track(work) {
    this.work.add(work);
    return work.finally(() => this.work.delete(work)).then(() => {});
  }
  // Waits for every addition, so a review started right after a click gets it.
  // Returns why some of them failed.
  async idle() {
    const errors = [];
    while (this.work.size) errors.push(...await Promise.all(this.work));
    return errors.filter(Boolean);
  }
  get() { return { items: this.items, pending: this.pending, adding: [...this.adding], message: this.message, error: this.error, addedUrl: this.addedUrl,
    ...(this.errorChange ? { change: this.errorChange } : {}) }; }
  add(input) { return this.disposed || this.pending ? Promise.resolve() : this.track(this.addUrl(input)); }
  async addUrl(input) {
    this.setRepository(this.cwd(), false);
    this.pending = true; this.error = false; this.errorChange = undefined; this.message = t('Reading patch details…'); this.addedUrl = undefined; this.changed();
    const generation = this.generation, signal = this.abort.signal;
    try {
      const target = changeUrl(input);
      if (this.items.some(p => p.number === target.number) || this.adding.has(target.number)) throw new Error(t('Change #{number} is already in the list.', { number: target.number }));
      const cwd = this.cwd();
      if (!cwd) throw new Error(t('Choose a local Git repository in Local commits before adding Gerrit patches.'));
      const binary = await this.find().catch(error => { throw error.code === 'version' ? error : new Error(t('Install gerrit-cli or configure its executable path in AI Settings.')); });
      if (this.disposed || generation !== this.generation) return;
      const item = await this.read(binary, target.url, cwd, { signal });
      if (this.disposed || generation !== this.generation) return;
      await verifyPatchProjects(cwd, [item]);
      if (this.disposed || generation !== this.generation) return;
      if (this.cwd() !== cwd) throw new Error(t('The selected repository changed. Add the Gerrit patch again.'));
      const next = [...this.items, item];
      this.items = next; this.addedUrl = input.trim(); this.message = t('Added change #{number}.', { number: item.number });
    } catch (e) {
      if (generation === this.generation) { this.error = true; this.message = e.message; return this.message; }
    } finally { if (generation === this.generation) { this.pending = false; if (!this.disposed) this.changed(); } }
  }
  // A change ticked in Waiting Review or In progress, with the patchset its row
  // showed. The change is read from Gerrit, as for a pasted URL. When another
  // patchset is current by now, nobody chose that one: it is not added.
  addChange(number, patchset) {
    if (this.disposed || !Number.isSafeInteger(number) || number < 1 || !Number.isSafeInteger(patchset) || patchset < 1 ||
      this.adding.has(number) || this.items.some(p => p.number === number && p.patchset === patchset)) return Promise.resolve();
    return this.track(this.addListed(number, patchset));
  }
  async addListed(number, patchset) {
    this.setRepository(this.cwd(), false);
    const cwd = this.cwd(), generation = this.generation, signal = this.abort.signal;
    this.adding.add(number); this.error = false; this.errorChange = undefined; this.message = ''; this.changed();
    try {
      if (!cwd) throw new Error(t('Choose a local Git repository in Local commits before adding Gerrit patches.'));
      const binary = await this.find().catch(error => { throw error.code === 'version' ? error : new Error(t('Install gerrit-cli or configure its executable path in AI Settings.')); });
      if (this.disposed || generation !== this.generation) return;
      const item = await this.read(binary, `${ORIGIN}/${number}`, cwd, { signal });
      if (this.disposed || generation !== this.generation) return;
      await verifyPatchProjects(cwd, [item]);
      if (this.disposed || generation !== this.generation) return;
      if (this.cwd() !== cwd) throw new Error(t('The selected repository changed. Select the change again.'));
      if (item.patchset !== patchset) {
        this.outdated(number);
        throw new Error(t('PS {ps} is current now, not PS {listed}. Select the change again once the list shows it.', { ps: item.patchset, listed: patchset }));
      }
      // In place of another patchset of the change, added by its URL.
      this.items = [...this.items.filter(p => p.number !== number), { ...item, listed: true }];
    } catch (e) {
      if (generation === this.generation) { this.error = true; this.errorChange = number; this.message = t('Change #{number}: {message}', { number, message: e.message }); return this.message; }
    } finally { if (generation === this.generation) { this.adding.delete(number); if (!this.disposed) this.changed(); } }
  }
  // The lists show newer patchsets: a change ticked there before is not the
  // one its row names any more. A patchset added by URL was asked for by number.
  // Returns what to tell the user when one was dropped.
  follow(rows) {
    const newer = new Map(rows.map(row => [row.number, row.ps]));
    const gone = this.items.filter(item => item.listed && newer.get(item.number) > item.patchset);
    if (!gone.length) return undefined;
    this.items = this.items.filter(item => !gone.includes(item));
    const [{ number }] = gone;
    this.error = true; this.errorChange = number;
    this.message = gone.length > 1 ? t('New patchsets were uploaded, so these changes are no longer selected: {list}. Select them again to review them.', { list: gone.map(item => `#${item.number}`).join(', ') }) :
      t('Change #{number}: {message}', { number, message: t('PS {ps} was uploaded, so the change is no longer selected. Select it again to review it.', { ps: newer.get(number) }) });
    return this.message;
  }
  // The patches a finished review took from the list.
  take(patches) {
    const done = new Set(patches.map(patch => `${patch.number}/${patch.patchset}`));
    this.items = this.items.filter(item => !done.has(`${item.number}/${item.patchset}`));
    if (!this.pending && !this.adding.size) { this.error = false; this.errorChange = undefined; this.message = ''; this.addedUrl = undefined; }
  }
  setRepository(repository, notify = true) {
    if (this.repository === repository) return;
    this.repository = repository;
    this.clear(notify);
  }
  async remove(number) {
    if (this.disposed || this.pending || !this.items.some(p => p.number === number)) return;
    this.pending = true; this.error = false; this.errorChange = undefined; this.message = t('Removing patch…'); this.changed();
    try {
      const next = this.items.filter(p => p.number !== number);
      this.items = next; this.message = '';
    } catch { this.error = true; this.message = t('Could not save the patch list. Try again.'); }
    finally { this.pending = false; if (!this.disposed) this.changed(); }
  }
  clear(notify = true) {
    ++this.generation; this.abort.abort(); this.abort = new AbortController();
    this.items = []; this.adding = new Set(); this.pending = false; this.error = false; this.errorChange = undefined; this.message = ''; this.addedUrl = undefined;
    if (notify && !this.disposed) this.changed();
  }
  dispose() { this.disposed = true; this.abort.abort(); }
}

module.exports = { changeUrl, readPatch, GerritPatches };
