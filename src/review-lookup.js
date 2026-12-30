'use strict';

const { git, resolveCommit, listCommits, mergedCommits, targetBranches, holdingBranches } = require('./git');
const { repositoryProject } = require('./gerrit-project');
const { resultKey, reviewedBy } = require('./review-targets');

// Finds earlier reviews of local commits for an agent that fixes their
// findings. A commit matches its own review first, then the reviews of earlier
// versions with the same Change-Id: amending or rebasing changes the SHA.
const SHA = /^[a-f0-9]{40,64}$/;
const CHANGE_ID = /^I[0-9a-f]{40}$/;
const ACTIVE = new Set(['running', 'cancelling']);
// A Gerrit change: its number, or its review.whamcloud.com URL in any form.
const CHANGE_URL = /^https:\/\/review\.whamcloud\.com\/(?:[^\s?#]+\/\+\/|(?:#\/)?c\/)?(\d+)(?:[/?#][^\s]*)?$/;
function changeNumber(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  const number = Number(/^\d+$/.test(text) ? text : CHANGE_URL.exec(text)?.[1]);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

async function commitInfo(repo, sha) {
  const output = await git(repo, ['log', '-1', '-z', '--format=%s%x01%(trailers:key=Change-Id,valueonly)%x01%ct', sha, '--']).catch(() => '');
  const [subject = '', ids = '', committed] = output.replace(/\0$/, '').split('\x01');
  const changeId = ids.trim().split('\n')[0].trim();
  return { subject: subject.trim(), changeId: CHANGE_ID.test(changeId) ? changeId : undefined,
    ...(Number(committed) ? { committedAt: Number(committed) * 1000 } : {}) };
}

// Without explicit commits: the current branch's commits not yet on its
// remote base branch (the local patch or series), else HEAD alone.
async function localSeries(repo) {
  const commits = await listCommits(repo, 50);
  if (!commits.length) return { commits: [] };
  const { base, merged } = await mergedCommits(repo, commits).catch(() => ({ merged: new Set() }));
  const local = base ? commits.filter(commit => !merged.has(commit.sha)) : [];
  return { base, commits: (local.length ? local : commits.slice(0, 1)).map(commit => commit.sha) };
}

const patchOf = (run, result) => run.gerritPatches?.find(patch => patch.id === resultKey(result));
// The finished review of a patchset whose commit lreview had not named yet when
// the batch was cut off. Nothing may be guessed in its place, HEAD least of all.
const unconfirmed = (run, result) => !SHA.test(result.sha || '') && ['clean', 'findings'].includes(result.status) && !!patchOf(run, result);

function entry(run, result, match, withFindings) {
  const patch = patchOf(run, result);
  const comments = result.comments || [];
  const findings = comments.filter(comment => comment.unresolved !== false);
  const location = ({ file, line, message }) => ({ file, line, message });
  const by = { ...run, ...reviewedBy(run, result) };
  return { review: run.id, run_status: run.status, status: result.status, match, reviewed_commit: result.sha,
    subject: result.subject || run.subjects?.find(item => item.sha === resultKey(result))?.subject,
    started_at: run.startedAt, finished_at: run.finishedAt, agent: by.agent, ...(by.fallbackFrom ? { fallback_from: by.fallbackFrom } : {}),
    ...(by.account ? { account: by.account.name } : {}), model: by.modelName || by.model, effort: by.effort || 'default', mode: run.mode, ...(run.since ? { since: run.since } : {}),
    ...(typeof result.lenses === 'string' ? { lenses: true, lens_profile: result.lenses } :
      run.lenses && result.lenses === undefined ? { lenses: true } : {}),
    ...(patch ? { gerrit: { change: patch.number, patchset: patch.patchset, project: patch.project } } : {}),
    ...(unconfirmed(run, result) ? { note: 'The batch stopped before lreview confirmed the commit of this patchset, so its diff cannot be opened and the review cannot be published.' } : {}),
    findings_count: findings.length,
    ...(withFindings ? { assessment: result.message || '', findings: findings.map(location),
      ...(comments.length > findings.length ? { notes: comments.filter(comment => comment.unresolved === false).map(location) } : {}) } : {}),
    ...(result.error ? { error: result.error } : {}) };
}

// The Change-Id of each commit this clone still has.
async function changeIdsOf(repo, shas) {
  const ids = new Map(), queue = [...new Set(shas)];
  while (queue.length) {
    const output = await git(repo, ['log', '-z', '--no-walk=unsorted', '--ignore-missing', '--format=%H%x01%(trailers:key=Change-Id,valueonly)', ...queue.splice(0, 500), '--']).catch(() => '');
    for (const record of output.split('\0')) {
      const [sha, value = ''] = record.split('\x01'), id = value.trim().split('\n')[0].trim();
      if (CHANGE_ID.test(id)) ids.set(sha.trim(), id);
    }
  }
  return ids;
}

// Whether two versions of a change are for one branch: true or false when it
// is certain, else undefined. branch is certain, among are the possible ones.
function sameTarget(a, b) {
  if (a.project && b.project && a.project !== b.project) return false;
  if (a.branch && b.branch) return a.branch === b.branch;
  const [left, right] = [a, b].map(place => place.branch ? [place.branch] : place.among || []);
  return left.length && right.length && !left.some(name => right.includes(name)) ? false : undefined;
}

// Reviews of other commits with the Change-Id of a commit. A port to another
// branch has it too, and its findings are not about this commit. When the
// branch of one of them is not known, the match says no more than it knows.
async function sameChange(repo, reviewed, commits) {
  const ids = await changeIdsOf(repo, [...commits, ...reviewed.map(({ result }) => result.sha).filter(Boolean)]);
  const related = new Map(commits.map(sha => [sha, ids.has(sha) ? reviewed.filter(({ result }) => result.sha !== sha && ids.get(result.sha) === ids.get(sha)) : []]));
  const shas = [...new Set([...related].flatMap(([sha, found]) => found.length ? [sha, ...found.map(({ result }) => result.sha)] : []))];
  if (!shas.length) return related;
  const project = await repositoryProject(repo).catch(() => undefined);
  const held = await holdingBranches(repo, shas).catch(() => new Map()), targets = await targetBranches(repo, shas, held).catch(() => new Map());
  // What the review saved comes first: more branches hold the commit later.
  const placeOf = ({ run, result }) => {
    const patch = patchOf(run, result), saved = patch?.branch ? patch : run.landsOn?.[result.sha];
    return saved?.branch ? { project: saved.project, branch: saved.branch } :
      { project: patch?.project || project, branch: targets.get(result.sha), among: held.get(result.sha) };
  };
  for (const [sha, found] of related) {
    if (!found.length) continue;
    const own = reviewed.filter(({ result }) => result.sha === sha).map(placeOf).find(place => place.branch) ||
      { project, branch: targets.get(sha), among: held.get(sha) };
    const matches = found.map(item => ({ ...item, same: sameTarget(own, placeOf(item)) })).filter(({ same }) => same !== false);
    related.set(sha, [...matches.filter(({ same }) => same).map(item => ({ ...item, match: 'earlier version' })),
      ...matches.filter(({ same }) => !same).map(item => ({ ...item, match: 'same Change-Id' }))]);
  }
  return related;
}

// stateOf(run, key): the Gerrit state of one result of a run. The key tells a
// local commit from a Gerrit patch with the same SHA.
async function findReviews(service, { repository, commits, subject, change, limit = 3 } = {}, { stateOf } = {}) {
  const repo = service.repository(repository);
  const reviewed = [...service.runs.values()].filter(run => run.repository === repo.id)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .flatMap(run => (run.results || []).filter(result => SHA.test(result.sha || '') || unconfirmed(run, result)).map(result => ({ run, result })));
  // The first match carries its findings and its Gerrit state.
  const entries = (found, match) => Promise.all(found.slice(0, limit).map(async (item, index) => {
    const state = index === 0 && await stateOf?.(item.run, resultKey(item.result)).catch(() => undefined);
    return { ...entry(item.run, item.result, item.match || match, index === 0), ...(state ? { gerrit_state: state } : {}) };
  }));
  // A Gerrit change, also when an agent passes its number or URL as the subject.
  const number = changeNumber(change ?? subject);
  if (change !== undefined && !number) throw new Error('Give a Gerrit change number or its review.whamcloud.com URL.');
  if (number) {
    return { repository: repo.id, change: number, reviews: await entries(reviewed.filter(({ run, result }) => patchOf(run, result)?.number === number), 'change') };
  }
  if (subject) {
    const text = subject.toLowerCase();
    return { repository: repo.id, subject, reviews: await entries(reviewed.filter(({ run, result }) => entry(run, result).subject?.toLowerCase().includes(text)), 'subject') };
  }
  const series = commits?.length ? { commits: await Promise.all(commits.map(ref => resolveCommit(repo.path, ref))) } : await localSeries(repo.path);
  const related = await sameChange(repo.path, reviewed, series.commits);
  const results = await Promise.all(series.commits.map(async sha => {
    const own = await commitInfo(repo.path, sha);
    const exact = reviewed.filter(({ result }) => result.sha === sha).map(item => ({ ...item, match: 'same commit' }));
    return { commit: sha, subject: own.subject, ...(own.changeId ? { change_id: own.changeId } : {}), reviews: await entries([...exact, ...related.get(sha)]) };
  }));
  return { repository: repo.id, ...(series.base ? { base: series.base } : {}), commits: results };
}

// The review an agent should re-check against: the one chosen in Reports & History.
async function reviewDetails(service, run, report, extra = {}) {
  const result = report.results?.[0];
  if (!result) return { review: run.id, status: report.status, subject: report.subjects?.[0]?.subject, ...(report.error ? { error: report.error } : {}), ...extra };
  const files = await service.reportFiles(run.id, report.reportSha).catch(() => []);
  return { ...entry(run, result, 'selected', true), ...(ACTIVE.has(report.status) ? { note: 'This review is still running.' } : {}),
    report_files: files, ...extra };
}

module.exports = { findReviews, reviewDetails, localSeries, commitInfo, changeNumber };
