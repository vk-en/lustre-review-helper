'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { changeDetails, readChange } = require('./gerrit-links');
const { ORIGIN, runGerrit, gerritEnvironment, draftsOnly } = require('./gerrit-cli');
const { fileLock } = require('./file-lock');
const { t } = require('./l10n');

// Jenkins builds a patchset again when someone replies BUILD on it, in capitals
// and nothing else. It answers "Build Started" when the build leaves its queue,
// after minutes or hours.
const COMMENT = 'BUILD';
// Until Jenkins answers, a second BUILD would only queue a second build. An
// answer this late is not coming: Jenkins can lose a request.
const ANSWER = 6 * 60 * 60 * 1000;

const isBuild = message => typeof message === 'string' && message.trim() === COMMENT;
// Gerrit writes UTC as 'YYYY-MM-DD HH:MM:SS.nnnnnnnnn'.
const time = value => {
  const match = typeof value === 'string' && value.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/);
  return match && Number.isFinite(Date.parse(`${match[1]}T${match[2]}Z`)) ? new Date(`${match[1]}T${match[2]}Z`).toISOString() : undefined;
};
const entries = list => Array.isArray(list) ? list : [];
const latest = times => times.filter(Boolean).sort().at(-1);

// The newest BUILD on a patchset in a comment timeline, by anyone, that Jenkins
// has not answered: `after` is its last word on the patchset.
const buildRequest = (data, patchset, after) => latest(entries(data?.timeline)
  .filter(entry => Number(entry?.patch_set) === patchset && isBuild(entry.message)).map(entry => time(entry.updated)).filter(at => at && (!after || at > after)));

// BUILD asks Jenkins for something and says nothing about the change. Is it the
// last thing the account said on it?
const lastWordIsBuild = (data, account, at) => !!at && entries(data?.timeline)
  .some(entry => entry?.author === account && isBuild(entry.message) && time(entry.updated) === at);
// What Gerrit writes in the name of whoever uploads, rebases or sets a topic, and
// a message that only counts comments.
const UNSAID = /^(?:Uploaded patch set |Hashtags? (?:added|removed):|Topic )|^Patch Set \d+: (?:Patch Set \d+ was rebased|Commit message was updated|New patch set was added|Cherry Picked from)|^Patch Set \d+:\s*(?:\(\d+ comments?\)|BUILD)?\s*$/;
// What the account said last before that: a comment, or a vote, which only the
// change messages tell.
function lastWords(data, account) {
  const own = list => entries(list).filter(entry => entry?.author === account && typeof entry.message === 'string');
  return latest([...own(data?.timeline).filter(entry => !isBuild(entry.message)).map(entry => time(entry.updated)),
    ...own(data?.messages).filter(entry => !UNSAID.test(entry.message)).map(entry => time(entry.date))]);
}

// Its build failed or never ran: BUILD can start one, unless one is asked for.
const unbuilt = item => item.build === 'failed' || (item.build === 'none' && item.ci !== 'passed');
const waitsForBuild = (item, now = Date.now()) => unbuilt(item) && !!item.buildAsked && now - Date.parse(item.buildAsked) < ANSWER;
const pendingBuild = (item, now = Date.now()) => unbuilt(item) && !!item.buildPending && now - Date.parse(item.buildPending) < ANSWER;
const needsBuild = (item, now) => unbuilt(item) && !waitsForBuild(item, now) && !pendingBuild(item, now);

// Use the Python of the configured CLI. A loose wrapper script does not
// authorize running an arbitrary executable next to it.
async function clientPython(binary) {
  const launcher = await fs.realpath(binary), bin = path.dirname(launcher);
  if (await fs.stat(path.join(bin, '..', 'pyvenv.cfg')).then(stat => stat.isFile(), () => false)) {
    const python = path.join(bin, 'python3');
    return fs.access(python, fs.constants.X_OK).then(() => python, () => undefined);
  }
  const file = await fs.open(launcher, 'r');
  try {
    const header = Buffer.alloc(512);
    await file.read(header);
    return /^#!(\/[^\r\n\0]*\/python(?:3(?:\.\d+)?)?)\r?\n/.exec(header.toString())?.[1];
  } catch { return undefined; }
  finally { await file.close(); }
}

// Never fall back to a message on "current" if pinning is unavailable.
async function postBuild(binary, number, cwd, project, ps, signal) {
  const unsupported = t('Gerrit CLI cannot send BUILD to a specific revision. Check its Python installation.');
  const python = await clientPython(binary);
  if (!python) return unsupported;
  const raw = await readChange(binary, `${ORIGIN}/${number}`, cwd, { signal });
  const item = changeDetails(raw, number);
  if (!item?.revision || raw.project !== project || raw.status !== 'NEW') return t('no longer in your lists');
  const reason = leftAlone(item, ps);
  if (reason) return reason;
  const response = await runGerrit(python, ['-I', '-B', path.join(__dirname, 'gerrit-build.py'), project, String(number), String(ps), item.revision], cwd, { timeout: 60000, signal });
  if (response.trim() === 'changed') return t('the patchset changed');
  if (response.trim() === 'unsupported') return unsupported;
  if (response.trim() !== 'sent') throw new Error('Unconfirmed BUILD.');
}

// Why a change is left alone, by what Gerrit says about it now.
function leftAlone(item, ps, now) {
  if (!item) return t('no longer in your lists');
  if (item.ps !== ps) return t('PS {ps} is current now', { ps: item.ps });
  if (item.build === 'running') return t('the build is running');
  if (waitsForBuild(item, now)) return t('BUILD was already sent');
  if (pendingBuild(item, now)) return t('BUILD unconfirmed');
  return needsBuild(item, now) ? undefined : t('the build passed');
}

// Replies BUILD on patchsets of a project. The lists are read from Gerrit again
// first, so a build that passed or started since the last refresh stays alone.
// One change at a time, and one window at a time: the next one sees what this
// one sent. Returns what happened to each: sent, left, failed or unknown.
async function sendBuilds({ queue, project, cwd, changes, lock, find, check, post = postBuild, log = () => {} }) {
  if (draftsOnly(await gerritEnvironment(cwd))) throw new Error(t('Gerrit CLI only saves drafts (GERRIT_CLI_MODE), and a draft starts no build, so BUILD was not sent.'));
  const release = await fileLock(lock, t('Another VS Code window is sending BUILD. Try again shortly.'));
  try {
    const connection = await check(cwd);
    if (connection.status !== 'connected') throw new Error(t('Gerrit CLI is not connected, so BUILD was not sent. {message}', { message: connection.message }));
    const binary = await find(), lists = await queue.current(project, cwd);
    const { signal } = queue.controller;
    const items = new Map([...lists.waiting, ...lists.progress].map(item => [item.number, item])), results = [];
    let lost = false;
    for (const { number, ps } of changes) {
      signal.throwIfAborted();
      const item = items.get(number), reason = leftAlone(item, ps, queue.now());
      if (reason) { results.push({ number, result: 'left', reason }); continue; }
      // Gerrit does not answer any more: the rest would only wait for it in turn.
      if (lost) { results.push({ number, result: 'failed' }); continue; }
      // Comments can change independently of the cached dashboard snapshot.
      const discussion = await queue.discussion(binary, number, cwd, { signal }).catch(() => undefined);
      if (!discussion || queue.disposed) { results.push({ number, result: 'failed' }); continue; }
      const asked = buildRequest(discussion, ps, item.buildAt);
      if (asked && queue.now() - Date.parse(asked) < ANSWER) {
        await queue.markBuild(project, number, ps, 'sent', asked);
        results.push({ number, result: 'left', reason: t('BUILD was already sent') });
        continue;
      }
      if (!await queue.markBuild(project, number, ps, 'pending')) {
        results.push({ number, result: 'failed' });
        continue;
      }
      let result = 'sent', skipped;
      try { skipped = await post(binary, number, cwd, project, ps, signal); }
      catch (error) {
        // An interrupted write stays pending until the next window checks Gerrit.
        if (signal.aborted) throw error;
        // Never its output, which can contain credentials.
        log(`BUILD on #${number}: Gerrit CLI ended with ${error.signal || error.code || 'an error'}.`);
        // gerrit-cli ends the same way when Gerrit refused the comment and when
        // the answer to an accepted one was lost. Gerrit knows which it was.
        const seen = await queue.discussion(binary, number, cwd, { signal }).then(data =>
          waitsForBuild({ ...item, buildAsked: buildRequest(data, ps, item.buildAt) }, queue.now()), () => undefined);
        result = seen ? 'sent' : seen === undefined ? 'unknown' : 'failed';
        lost = seen === undefined;
      }
      results.push(skipped ? { number, result: 'left', reason: skipped } : { number, result });
      if (result !== 'unknown') await queue.markBuild(project, number, ps, skipped ? 'clear' : result).catch(error => log(`Gerrit reviews: ${error.message}`));
    }
    return results;
  } finally { await release(); }
}

module.exports = { ANSWER, buildRequest, lastWordIsBuild, lastWords, waitsForBuild, pendingBuild, needsBuild, sendBuilds };
