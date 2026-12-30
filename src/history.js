'use strict';

const { resultKey, reviewedBy } = require('./review-targets');
const { signatureOf } = require('./signature');

const known = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const finished = run => !['running', 'cancelling'].includes(run.status);
function subjects(run) {
  return (run.commits || []).map(sha => ({ sha, subject: run.subjects?.find(c => c.sha === sha)?.subject ||
    run.results?.find(c => resultKey(c) === sha)?.subject || sha.slice(0, 12) }));
}
const title = run => subjects(run).map(c => c.subject).join(' / ');

// The service still owns one batch; History and notifications address its patches.
function reports(run) {
  return subjects(run).map(commit => {
    const result = run.results?.find(r => resultKey(r) === commit.sha);
    const single = (run.batchSize ?? run.commits.length) === 1;
    const completed = ['clean', 'findings'].includes(result?.status);
    const progress = run.progress?.items?.[commit.sha];
    const { log, ...metadata } = run, signature = signatureOf(run, result);
    return { ...metadata, id: single ? run.id : `${run.id}:${commit.sha}`, runId: run.id, reportSha: commit.sha,
      ...reviewedBy(run, result), ...(signature ? { signature } : {}),
      gerritPatch: run.gerritPatches?.find(patch => patch.id === commit.sha),
      commits: [commit.sha], subjects: [commit], results: result ? [result] : [],
      status: completed ? 'completed' : ['timeout', 'stalled', 'invalid-json'].includes(result?.status) ? 'failed' : result?.status || run.status,
      error: completed ? undefined : result?.error || run.error,
      startedAt: progress?.startedAt || run.startedAt, finishedAt: progress?.finishedAt || run.finishedAt,
      usage: single ? run.usage : run.usage?.byCommit?.[commit.sha],
      ...(!single || known(result?.duration) ? { durationSeconds: known(result?.duration) ? result.duration : null } : {}) };
  });
}

// lreview names a class in each comment on a backport: the original change has
// the problem too (UPSTREAM, UPSTREAM-BLOCKER), or only the backport (BACKPORT).
// The review of any other change names none: undefined.
const CLASS = /^\s*(?:\*\*)?\([\w-]+\)(?:\*\*)?\s+(?:\*\*)?(UPSTREAM|BACKPORT)\b/;
function source(results) {
  const classes = results.flatMap(r => r.comments || []).map(comment => CLASS.exec(comment.message)?.[1]);
  if (!classes.some(Boolean)) return undefined;
  const upstream = classes.filter(name => name === 'UPSTREAM').length;
  return upstream === classes.length ? 'upstream' : upstream ? 'both' : 'backport';
}

// Every comment counts, also one that asks for no action here (unresolved:
// false), such as a defect of the original change in the review of its backport.
function findings(results, expected) {
  const complete = results.filter(r => ['clean', 'findings'].includes(r.status));
  if (!complete.length) return null;
  const counts = { total: 0, defect: 0, minor: 0, suggestion: 0, typo: 0, style: 0, nit: 0, note: 0, other: 0, commitMessage: 0,
    partial: complete.length < expected };
  for (const result of complete) for (const comment of result.comments || []) {
    // Use the protocol's explicit leading category, never infer severity from prose.
    const category = String(comment.message || '').match(/^\s*(?:\*\*)?\((defect|minor|suggestion|typo|style|nit|note)\)/i)?.[1]?.toLowerCase() || 'other';
    counts.total++; counts[category]++;
    if (['/COMMIT_MSG', 'COMMIT_MSG', 'COMMIT_MESSAGE'].includes(comment.file)) counts.commitMessage++;
  }
  return counts;
}

function summarize(run) {
  const results = run.results || [], usage = run.usage || {}, total = run.commits?.length || 0;
  const reportedTokens = results.filter(r => known(r.tokens)), reportedCosts = results.filter(r => known(r.costUsd));
  const tokens = known(usage.tokens) ? usage.tokens : reportedTokens.length ? reportedTokens.reduce((sum, r) => sum + r.tokens, 0) : null;
  const estimated = known(usage.estimatedCostUsd);
  const cost = estimated ? usage.estimatedCostUsd : known(usage.costUsd) ? usage.costUsd :
    reportedCosts.length ? reportedCosts.reduce((sum, r) => sum + r.costUsd, 0) : null;
  const elapsed = Object.hasOwn(run, 'durationSeconds') ? run.durationSeconds : (Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000;
  return { elapsed: known(elapsed) ? elapsed : null, tokens, cost,
    tokenPartial: usage.tokensPartial ?? reportedTokens.length < total,
    costPartial: usage.costPartial ?? reportedCosts.length < total,
    credits: known(usage.credits) ? usage.credits : null,
    costLabel: estimated ? 'API estimate' : run.agent === 'claude' ? 'Est. cost' : 'Cost',
    findings: findings(results, total), source: source(results),
    commits: subjects(run).map(commit => {
      const result = results.find(r => resultKey(r) === commit.sha);
      const measured = usage.byCommit?.[commit.sha];
      const tokens = measured?.tokens ?? result?.tokens;
      const cost = measured?.estimatedCostUsd ?? measured?.costUsd ?? result?.costUsd;
      return { ...commit, status: result?.status || run.status, elapsed: known(result?.duration) ? result.duration : null,
        tokens: known(tokens) ? tokens : null, cost: known(cost) ? cost : null,
        findings: findings(result ? [result] : [], 1) };
    }) };
}

module.exports = { finished, subjects, title, findings, summarize, reports };
