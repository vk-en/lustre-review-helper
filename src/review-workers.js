'use strict';

const { slugTarget } = require('./review-targets');

const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const sum = values => values.some(v => v != null) ? values.reduce((a, b) => a + (b || 0), 0) : null;

// All worker filenames have the same stem, including the invocation id.
// Ignore prompts, telemetry and any unrelated JSONL files in the directory.
function workerLog(name) {
  if (/^(?:conflicts|validation)-/.test(name)) return;
  const match = /^(.+)\.(log|stalled\.jsonl|before-lenses\.jsonl|lens-([a-z-]+)\.jsonl)$/.exec(name);
  if (!match) return;
  const stem = match[1];
  const slug = stem.replace(/^kreview-/, '').replace(/-\d{8}-\d{6}\.\d+(?:-\d+)?(?:\.fallback)?$/, '').replace(/-light$/, '');
  return { log: stem + '.log', slug, lens: match[3], before: match[2] === 'before-lenses.jsonl', stalled: match[2] === 'stalled.jsonl' };
}

// A missing measurement is different from a reported zero. Credits and USD
// are independent, and only the combined API estimate includes estimated rows.
function totals(parts) {
  const estimates = parts.some(p => p.estimatedCostUsd != null);
  return {
    tokens: sum(parts.map(p => p.tokens)),
    costUsd: sum(parts.map(p => p.costUsd)),
    estimatedCostUsd: estimates ? sum(parts.map(p => p.estimatedCostUsd ?? p.costUsd)) : null,
    credits: sum(parts.map(p => p.credits)),
    tokensPartial: parts.some(p => p.tokens == null || p.tokensPartial),
    costPartial: parts.some(p => p.costPartial || (p.costUsd == null && p.credits == null && p.estimatedCostUsd == null)),
  };
}

function measure(worker, metrics) {
  const costUsd = worker.finalCostUsd ?? worker.costUsd ?? metrics?.cost(worker.sessionId) ?? null;
  const session = worker.session;
  const tokens = worker.sessionTokens ?? worker.tokens ?? session?.sessionTokens ?? null;
  return { tokens, costUsd,
    estimatedCostUsd: costUsd == null ? session?.estimatedCostUsd ?? worker.turnEstimate ?? null : null,
    credits: worker.finalCredits ?? worker.credits,
    tokensPartial: !!worker.augmentPartial || !!worker.augmentMissingUsage || !!worker.backlog || (!!session?.sessionBacklog && worker.tokens == null),
    costPartial: !!session?.estimateIncomplete || !!session?.sessionBacklog || !!worker.backlog };
}

function reviewerUsage(workers, metrics) {
  // Once resumed, both turn.completed and the rollout count the entire
  // thread, so the first pass is already part of the resumed one.
  const before = workers.find(w => w.before);
  const resumed = before?.session && workers.find(w => !w.before && w.session === before.session);
  if (!resumed) return totals(workers.map(w => measure(w, metrics)));
  const usage = measure(resumed, metrics);
  if (usage.tokens == null) {
    usage.tokens = before.tokens;
    usage.tokensPartial = true;
  }
  if (usage.estimatedCostUsd == null) {
    usage.estimatedCostUsd = before.turnEstimate ?? null;
    usage.costPartial = true;
  }
  return usage;
}

function commitUsage(run, key, workers, entry, metrics, final) {
  const item = run.progress?.items?.[key] || {};
  const ended = !!(entry || item.finishedAt || final);
  const reviewers = workers.filter(w => !w.lens);
  const main = reviewers.find(w => !w.before);
  const before = reviewers.find(w => w.before);
  const lenses = new Map(Object.entries(item.lenses || {}));
  for (const worker of workers) {
    if (!worker.lens) continue;
    const phase = lenses.get(worker.lens);
    const state = phase?.state === 'failed' ? 'failed' : worker.outcome || phase?.state || 'running';
    lenses.set(worker.lens, { ...measure(worker, metrics), state,
      startedAt: phase?.startedAt || worker.startedAt,
      finishedAt: worker.outcome ? worker.lastActivityAt : phase?.finishedAt });
  }
  // Native Claude lenses are already in the main stream and its final bill.
  const native = [...(main?.subagents?.values() || [])];
  const details = [...lenses].map(([name, lens]) => ({ name, ...lens })).concat(native.map(lens => ({
    name: lens.name, state: lens.state, startedAt: lens.startedAt, finishedAt: lens.finishedAt,
    // Streamed replies carry the output count from before they were written.
    tokens: lens.tokens ?? sum([...lens.messages.values()]), tokensPartial: lens.tokens == null, costUsd: lens.costUsd,
  })));
  for (const lens of details) {
    lens.role = 'lens';
    if (ended && lens.state === 'running') {
      lens.state = 'stopped';
      lens.finishedAt = item.finishedAt || new Date().toISOString();
    }
  }
  const reviewer = reviewerUsage(reviewers, metrics);
  if (run.agent === 'claude' && main && main.tokens == null) {
    const values = [sum([...main.mainMessages.values()]), ...details.map(lens => lens.tokens)];
    reviewer.tokens = sum(values);
    reviewer.tokensPartial = !!main.backlog || values.includes(null);
  } else if (native.length && main.sessionTokens == null) reviewer.tokensPartial = true;
  if (native.length && reviewer.costUsd == null) {
    reviewer.costUsd = sum(native.map(lens => lens.costUsd));
    reviewer.costPartial = true;
  }
  const usage = totals([...(reviewers.length ? [reviewer] : []), ...lenses.values()]);
  // Failed workers can report per-request usage without a final bill.
  // Their measurements are lower bounds even when the manifest looks complete.
  const interrupted = (entry?.status && !['clean', 'findings'].includes(entry.status)) ||
    details.some(lens => ['failed', 'stopped'].includes(lens.state));
  // lreview adds the before-lenses turn and external lenses to these fields.
  // Timeout/stall entries only contain a live count from the main log.
  // Keep the larger observed count without adding two overlapping totals.
  if (['timeout', 'stalled'].includes(entry?.status)) {
    if (number(entry.tokens) !== null) usage.tokens = Math.max(usage.tokens || 0, entry.tokens);
    usage.tokensPartial = true;
    usage.costPartial = true;
  } else if (number(entry?.tokens) !== null) {
    // lreview counts the first pass of a resumed Codex thread twice and
    // leaves out Claude's subagents. Replace its count of the reviewer, but
    // keep the rest: it may include a turn whose log is not read here.
    const counted = reviewers.map(w => w.tokens);
    const known = counted.length > 0 && reviewer.tokens != null && !counted.includes(null);
    const reported = entry.tokens + (known ? reviewer.tokens - sum(counted) : 0);
    usage.tokensPartial = usage.tokens > reported || (native.length > 0 && main.sessionTokens == null);
    usage.tokens = Math.max(usage.tokens || 0, reported);
  }
  if (number(entry?.cost_usd) !== null) {
    usage.costPartial = usage.costUsd > entry.cost_usd + 1e-8;
    usage.costUsd = Math.max(usage.costUsd || 0, entry.cost_usd);
    usage.estimatedCostUsd = null;
  }
  if (interrupted) usage.tokensPartial = usage.costPartial = true;
  if (details.length || before) {
    const waiting = details.some(lens => lens.state === 'running');
    const startedAt = item.reviewerStartedAt || (run.agent === 'auggie' ? main?.startedAt : item.startedAt || before?.startedAt || main?.startedAt);
    const status = entry?.status || item.state;
    const state = ended ? ['clean', 'findings'].includes(status) ? 'completed' : 'stopped' :
      !startedAt ? 'queued' : waiting ? 'waiting' : 'running';
    const row = { role: 'reviewer', state, startedAt, finishedAt: item.finishedAt || (ended ? main?.lastActivityAt : undefined), ...reviewer };
    if (native.length) {
      // Only show costs on a row if they can be attributed to that worker.
      row.tokens = main.tokens ?? sum([...main.mainMessages.values()]);
      row.costUsd = null;
    }
    usage.workers = [row, ...details];
  }
  return usage;
}

function reviewUsage(run, workers, done, metrics, final) {
  const groups = new Map();
  const byLog = new Map(done.map(e => [e.log, e.target]));
  for (const w of workers) {
    const key = byLog.get(w.log) || slugTarget(run, w.slug) ||
      (run.commits.includes(w.slug) ? w.slug : run.commits.length === 1 && !w.log.startsWith('kreview-') ? run.commits[0] : undefined);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(w);
  }
  const byCommit = {};
  for (const key of run.commits) {
    const entry = done.find(e => e.target === key);
    if (entry || groups.has(key) || run.progress?.items?.[key]?.lenses) {
      const group = groups.get(key) || [];
      const active = group.filter(w => !w.stalled);
      const usage = commitUsage(run, key, active, entry, metrics, final);
      // A retry moves its first log to .stalled.jsonl. The manifest covers
      // only the retry and its lenses. A resumed thread is cumulative.
      const attempts = group.filter(w => w.stalled && !active.some(other =>
        (w.session && w.session === other.session) || (w.ino && w.ino === other.ino)));
      if (attempts.length) {
        const previous = attempts.map(worker => {
          const measured = measure(worker, metrics);
          if (run.agent === 'claude' && measured.tokens == null) {
            measured.tokens = sum([...worker.mainMessages.values()]);
          }
          return measured;
        });
        // The interrupted requests have no guaranteed final count.
        for (const part of [usage, usage.workers?.[0]]) {
          if (part) Object.assign(part, totals([part, ...previous]), { tokensPartial: true, costPartial: true });
        }
      }
      byCommit[key] = usage;
    }
  }
  const usage = totals(run.commits.map(key => byCommit[key] || {}));
  return { ...usage, byCommit };
}

module.exports = { number, sum, workerLog, reviewUsage };
