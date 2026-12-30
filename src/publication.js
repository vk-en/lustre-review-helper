'use strict';

const path = require('node:path');
const { execFile } = require('node:child_process');
const { artifact, readFindings } = require('./service');
const { gerritTarget, resultKey } = require('./review-targets');
const { ORIGIN, gerritEnvironment, draftsOnly } = require('./gerrit-cli');
const { UNCONFIRMED } = require('./publication-registry');
const { t } = require('./l10n');

const active = run => ['running', 'cancelling'].includes(run.status);
const uncertain = () => Object.assign(new Error(t('Publication status is uncertain. Check the patch in Gerrit before retrying.')), { uncertain: true });

async function postTarget(service, id, key) {
  const run = service.get(id);
  if (active(run) || service.children.has(id)) throw new Error(t('Wait for this review batch to finish.'));
  const patch = run.gerritPatches?.find(p => p.id === key);
  if (!patch || gerritTarget(patch).id !== key) throw new Error(t('Only Gerrit reviews can be published.'));
  const result = run.results?.find(r => resultKey(r) === key);
  if (!['clean', 'findings'].includes(result?.status)) throw new Error(t('This patch has no completed review to publish.'));
  const directory = path.join(service.storage, id, 'artifacts');
  const summary = await artifact(directory, 'summary.json');
  const manifestKey = String(patch.number) + (run.mode === 'light' ? '-light' : '');
  const entry = summary[manifestKey];
  if (!entry || entry.local !== false || ![undefined, 'gerrit'].includes(entry.provider) ||
      entry.base_url !== ORIGIN || entry.number !== patch.number || entry.patchset !== patch.patchset ||
      !/^[a-f0-9]{40,64}$/.test(entry.sha || '') || entry.sha !== result.sha ||
      (patch.revision && entry.sha !== patch.revision) || (entry.repository && entry.repository !== patch.project) ||
      (entry.mode || 'full') !== run.mode || entry.status !== result.status) {
    throw new Error(t('The saved result does not match the reviewed Gerrit patchset. Publication was blocked.'));
  }
  if (entry.status === 'findings') await readFindings(directory, entry, { publishing: true });
  return { run, patch, directory, manifestKey, entry };
}

// lreview post owns revision pinning, the manifest lock, no-vote policy and
// duplicate prevention. Never pass --force or omit the selected manifest key.
function post(binary, args, cwd, env) {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, args, {
      cwd, env, timeout: 120000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
    }, (error, _stdout, stderr) => {
      // lreview records posted=true in both modes. gerrit-cli reports the
      // completed conversion to private drafts on stderr.
      if (!error) return resolve(/^\[GERRIT_CLI_MODE=drafts\] created \d+ draft comment\(s\); nothing is published\./m.test(stderr) ? 'drafted' : 'posted');
      // lreview ends the same way when Gerrit refused the review and when the
      // answer to an accepted one was lost. Only a program that never started sent nothing.
      reject(child.pid === undefined ? new Error(t('lreview could not be started, so nothing was published. Check its path in AI Settings.')) : uncertain());
    });
  });
}

const values = patch => ({ number: patch.number, ps: patch.patchset });
const readyState = (patch, env) => draftsOnly(env) ?
  { status: 'ready', draftsOnly: true, message: t('Saves private drafts on Gerrit #{number}, patchset {ps}.', values(patch)) } :
  { status: 'ready', message: t('Publishes the assessment and inline comments to #{number}, patchset {ps}. No vote is added.', values(patch)) };

// registry: the record every window shares, when there is one.
// check: tells whether gerrit-cli is connected for a repository.
class GerritPublication {
  constructor({ service, find, registry, check, execute = post, changed = () => {} }) {
    Object.assign(this, { service, find, registry, check, execute, changed });
    this.states = new Map(); this.pending = new Set();
  }
  identity(id, key) { return `${id}:${key}`; }
  get(id, key) {
    const state = this.states.get(this.identity(id, key)) || { status: 'checking', message: t('Checking saved review…') };
    const patch = ['ready', 'error'].includes(state.status) && this.registry && this.service.runs.get(id)?.gerritPatches?.find(item => item.id === key);
    // Another review of the patchset, from any window, holds it.
    const claim = patch && !this.pending.has(this.identity(id, key)) && this.registry.claim(patch);
    if (!claim) return state;
    return claim.state === 'sending' ? { status: 'busy', message: t('Another VS Code window is publishing this patchset.') } :
      { status: 'unknown', message: uncertain().message };
  }
  // While one of its reports is on the way to Gerrit, a run must keep its files.
  busy(id) { return [...this.pending].some(identity => identity.startsWith(`${id}:`)); }
  async save(id, key, saved) {
    const run = this.service.runs.get(id);
    run.publications ||= {};
    if (saved) run.publications[key] = saved; else delete run.publications[key];
    await this.service.persist(run);
  }
  // A send nobody confirmed, once lreview's own record or the user's answer,
  // given in any window, says how it ended. Returns what stays unconfirmed.
  async settled(run, key, patch, entry) {
    const saved = run.publications?.[key];
    if (!UNCONFIRMED.has(saved?.status)) return saved;
    // lreview notes the end of a full publication, and also of one in drafts mode.
    const sent = entry.posted && !saved.draft && saved.status === 'publishing';
    const result = sent ? 'posted' : this.registry?.settledSince(patch, saved.updatedAt)?.result;
    if (!result) return saved;
    await this.save(run.id, key, result === 'none' ? undefined : { status: result, updatedAt: (sent && entry.posted_at) || saved.updatedAt });
    const current = this.service.runs.get(run.id);
    // Without this the next start of any window records it.
    if (sent) await this.registry?.record(current).catch(() => {});
    return current.publications[key];
  }
  async refresh(id, key) {
    const identity = this.identity(id, key);
    if (this.pending.has(identity)) return;
    try {
      const { run, entry, patch } = await postTarget(this.service, id, key);
      const saved = await this.settled(run, key, patch, entry);
      const text = value => typeof value === 'string' && value.trim() ? value.trim() : undefined;
      let state;
      if (saved?.status === 'drafted') {
        state = { status: 'drafted', message: t('Drafts saved on Gerrit #{number}, patchset {ps}. Open Gerrit to publish them.', values(patch)) };
      } else if (UNCONFIRMED.has(saved?.status)) {
        state = { status: 'unknown', message: uncertain().message };
      } else if (entry.posted || saved?.status === 'posted') {
        state = { status: 'posted', message: t('Published to Gerrit #{number}, patchset {ps}.', values(patch)),
          postedAt: text(entry.posted_at) || (saved?.status === 'posted' ? text(saved.updatedAt) : undefined) };
      } else state = readyState(patch, await gerritEnvironment(run.repo));
      this.states.set(identity, state);
    } catch (error) { this.states.set(identity, { status: 'unavailable', message: error.message }); }
  }
  // Answers given in other windows, for the sends of this one.
  async sync() {
    for (const run of this.service.runs.values()) {
      for (const [key, saved] of Object.entries(run.publications || {})) if (UNCONFIRMED.has(saved?.status)) await this.refresh(run.id, key);
    }
  }
  // What the user found in Gerrit after a send nobody confirmed, by this run
  // or by another review of the same patchset.
  async settle(id, key, published) {
    const run = this.service.get(id), patch = run.gerritPatches?.find(item => item.id === key), saved = run.publications?.[key];
    if (!patch || typeof published !== 'boolean' || this.pending.has(this.identity(id, key))) return;
    const own = UNCONFIRMED.has(saved?.status), claim = this.registry?.claim(patch);
    if (!own && !claim) return;
    const drafts = own ? !!saved.draft : !!claim.draft, result = !published ? 'none' : drafts ? 'drafted' : 'posted';
    const owner = !claim?.run || claim.run === id;
    const at = [saved?.updatedAt, claim?.at].find(value => Date.parse(value) > 0) || new Date().toISOString();
    await this.registry?.settle(patch, result, { postedAt: at, run: owner ? id : claim.run, ...(owner ? { signature: this.service.signatureOf(id, key) } : {}) });
    if (own) await this.save(id, key, published ? { status: result, updatedAt: at } : undefined);
    await this.refresh(id, key);
    this.changed();
  }
  // automatic: sent by the choice on Review, not by a click.
  async publish(id, key, { automatic = false, allowed = () => true, environment } = {}) {
    const identity = this.identity(id, key);
    if (this.pending.has(identity)) return;
    this.pending.add(identity);
    let draftMode = environment ? draftsOnly(environment) : !!this.get(id, key).draftsOnly;
    this.states.set(identity, { status: 'publishing', draftsOnly: draftMode, message: draftMode ? t('Saving drafts…') : t('Publishing to Gerrit…') }); this.changed();
    let started = false, outcome;
    const save = status => this.save(id, key, status && { status, updatedAt: new Date().toISOString(), ...(draftMode ? { draft: true } : {}) });
    try {
      const target = await postTarget(this.service, id, key);
      const saved = (await this.settled(target.run, key, target.patch, target.entry))?.status;
      if (target.entry.posted || ['posted', 'drafted'].includes(saved)) return;
      if (UNCONFIRMED.has(saved)) throw uncertain();
      const env = environment || await gerritEnvironment(target.run.repo), binary = await this.find();
      draftMode = draftsOnly(env);
      // Found out before anything is sent, so the review can simply be sent again.
      const connection = await this.check?.(target.run.repo);
      if (connection && connection.status !== 'connected') throw new Error(t('Gerrit CLI is not connected, so nothing was published. {message}', { message: connection.message }));
      if (!allowed()) return;
      this.service.signInFull(id, key, automatic);
      // Capture the same signature used in the human-readable report, including
      // for reports produced before signatures were introduced.
      await this.service.reportFiles(id, key);
      const signature = this.service.signatureOf(id, key);
      if (!signature) throw new Error(t('The report signature is unavailable. Reopen the report and retry.'));
      try { await save(draftMode ? 'drafting' : 'publishing'); }
      catch (error) { delete this.service.runs.get(id).publications[key]; throw error; }
      if (!allowed()) { await save(); return; }
      started = true;
      outcome = await this.execute(binary, ['post', target.manifestKey, '--results-dir', target.directory, '--prefix', signature], target.run.repo, env)
        // lreview may have noted the publication before it failed.
        .catch(async error => {
          if (!error.uncertain || draftMode || !(await postTarget(this.service, id, key).catch(() => undefined))?.entry.posted) throw error;
          return 'posted';
        });
      const confirmed = await postTarget(this.service, id, key);
      if (!confirmed.entry.posted || (draftMode && outcome !== 'drafted')) {
        throw Object.assign(new Error(t('Publication was not confirmed. Check the patch in Gerrit before retrying.')), { uncertain: true });
      }
      await save(outcome === 'drafted' ? 'drafted' : 'posted');
    } catch (error) {
      if (started && outcome) error.uncertain = true;
      // Nothing more can be done about a full disk here: the state on it, a
      // send that began, is read as an unconfirmed one.
      if (started) await save(error.uncertain ? 'unknown' : 'error').catch(() => {});
      this.states.set(identity, { status: error.uncertain ? 'unknown' : 'error', draftsOnly: draftMode, message: error.message });
      throw error;
    } finally {
      this.pending.delete(identity);
      if (this.states.get(identity).status === 'publishing') await this.refresh(id, key);
      this.changed();
    }
  }
}

module.exports = { GerritPublication, postTarget };
