'use strict';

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
const needsBuild = (item, now) => unbuilt(item) && !waitsForBuild(item, now);

const postBuild = (binary, number, cwd) => runGerrit(binary, ['message', `${ORIGIN}/${number}`, COMMENT], cwd, { timeout: 60000 });

// Why a change is left alone, by what Gerrit says about it now.
function leftAlone(item, ps) {
  if (!item) return t('no longer in your lists');
  if (item.ps !== ps) return t('PS {ps} is current now', { ps: item.ps });
  if (item.build === 'running') return t('the build is running');
  if (waitsForBuild(item)) return t('BUILD was already sent');
  return needsBuild(item) ? undefined : t('the build passed');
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
    const items = new Map([...lists.waiting, ...lists.progress].map(item => [item.number, item])), results = [];
    let lost = false;
    for (const { number, ps } of changes) {
      const item = items.get(number), reason = leftAlone(item, ps);
      if (reason) { results.push({ number, result: 'left', reason }); continue; }
      // Gerrit does not answer any more: the rest would only wait for it in turn.
      if (lost) { results.push({ number, result: 'failed' }); continue; }
      let result = 'sent';
      try { await post(binary, number, cwd); }
      catch (error) {
        // Never its output, which can contain credentials.
        log(`BUILD on #${number}: gerrit message ended with ${error.signal || error.code || 'an error'}.`);
        // gerrit-cli ends the same way when Gerrit refused the comment and when
        // the answer to an accepted one was lost. Gerrit knows which it was.
        const seen = await queue.discussion(binary, number, cwd).then(data => !!buildRequest(data, ps, item.buildAt), () => undefined);
        result = seen ? 'sent' : seen === undefined ? 'unknown' : 'failed';
        lost = seen === undefined;
      }
      results.push({ number, result });
      if (result === 'sent') await queue.markBuild(project, number, ps).catch(error => log(`Gerrit reviews: ${error.message}`));
    }
    return results;
  } finally { await release(); }
}

module.exports = { ANSWER, buildRequest, lastWordIsBuild, lastWords, waitsForBuild, needsBuild, sendBuilds };
