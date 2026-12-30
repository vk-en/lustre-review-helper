'use strict';

const { summarize } = require('./history');
const { reviewedBy, resultKey } = require('./review-targets');
const known = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;

// A retry with another agent belongs to that agent, without the account
// selected for the original one. Keep one replaceable ledger entry per run.
// Subtract only attributable amounts, preserving the batch's measured totals
// (including earlier attempts that have no result of their own).
function splitUsage(run, summary, entry) {
  const fallbacks = (run.results || []).filter(result => reviewedBy(run, result).fallbackFrom);
  if (!fallbacks.length) return;
  const remaining = { ...entry }, parts = [];
  const metrics = ['tokens', 'cost', 'credits'];
  for (const result of fallbacks) {
    const key = resultKey(result), commit = summary.commits.find(item => item.sha === key);
    if (!commit) continue;
    const usage = run.usage?.byCommit?.[key], single = summary.commits.length === 1;
    const part = { agent: result.agent, model: result.model || '', modelName: result.model || 'Unknown',
      tokens: commit.tokens ?? (single ? entry.tokens : null), cost: commit.cost ?? (single ? entry.cost : null),
      credits: result.agent === 'auggie' ? usage?.credits ?? (single ? entry.credits : null) : null,
      tokenPartial: usage?.tokensPartial ?? entry.tokenPartial, costPartial: usage?.costPartial ?? entry.costPartial,
      estimated: result.agent === 'claude' || known(usage?.estimatedCostUsd) };
    for (const metric of metrics) {
      if (!known(part[metric])) continue;
      if (!known(remaining[metric]) || part[metric] > remaining[metric] + 1e-8) {
        part[metric] = null;
        continue;
      }
      const rest = remaining[metric] - part[metric];
      remaining[metric] = rest > 1e-8 ? rest : 0;
    }
    parts.push(part);
  }
  if (!parts.length) return;
  if (parts.length < summary.commits.length || metrics.some(key => remaining[key] > 0)) parts.push(remaining);
  return parts;
}

// One snapshot per batch: replacing a live snapshot never adds the same tokens
// twice. This ledger is independent of the visible history and report files.
class UsageStatistics {
  constructor(saved = {}) {
    this.entries = new Map();
    this.excluded = new Set(saved.excluded || []);
    this.resetAt = saved.resetAt;
    for (const [id, entry] of Object.entries(saved.entries || {})) this.put(id, entry);
  }

  put(id, source) {
    if (this.excluded.has(id)) return false;
    const entry = { ...source, agent: source.agent || 'codex' };
    // Old windows and archive imports cannot resurrect pre-reset usage.
    if (this.resetAt && (!entry.startedAt && !entry.observedAt || (entry.startedAt || entry.observedAt) < this.resetAt)) return false;
    const previous = this.entries.get(id);
    // A crash can leave run.json older than the independently saved live usage.
    if (previous?.observedAt && entry.observedAt && entry.observedAt < previous.observedAt) return false;
    if (JSON.stringify(previous) === JSON.stringify(entry)) return false;
    this.entries.set(id, entry);
    return true;
  }

  merge(saved = {}) {
    for (const id of saved.excluded || []) { this.excluded.add(id); this.entries.delete(id); }
    for (const [id, entry] of Object.entries(saved.entries || {})) this.put(id, entry);
  }

  record(run) {
    const summary = summarize(run);
    const entry = { agent: run.agent, ...(run.account ? { account: run.account } : {}), model: run.model || '', modelName: run.modelName || run.model || 'Unknown',
      tokens: summary.tokens, cost: summary.cost, credits: summary.credits,
      tokenPartial: summary.tokenPartial, costPartial: summary.costPartial,
      estimated: summary.costLabel !== 'Cost', startedAt: run.startedAt,
      observedAt: run.usage?.sampledAt || run.finishedAt || run.startedAt };
    entry.parts = splitUsage(run, summary, entry);
    return this.put(run.id, entry);
  }

  reset(runs = [], resetAt = this.resetAt) {
    // Keep reset runs excluded on reload/backfill, even if their files remain.
    for (const id of this.entries.keys()) this.excluded.add(id);
    for (const run of runs) this.excluded.add(run.id);
    this.entries.clear();
    this.resetAt = resetAt;
  }

  snapshot() {
    return { version: 2, entries: Object.fromEntries(this.entries), excluded: [...this.excluded], resetAt: this.resetAt };
  }

  rows() {
    const groups = new Map();
    for (const entry of [...this.entries.values()].flatMap(batch => Array.isArray(batch.parts) ? batch.parts : [batch])) {
      const key = JSON.stringify([entry.agent, entry.model, entry.account?.id]);
      if (!groups.has(key)) groups.set(key, { agent: entry.agent, ...(entry.account ? { account: entry.account.name } : {}), model: entry.model, modelName: entry.modelName,
        tokens: null, cost: null, credits: null, tokenPartial: false, costPartial: false, creditsPartial: false, estimated: false });
      const row = groups.get(key);
      if ((!row.modelName || row.modelName === row.model) && entry.modelName) row.modelName = entry.modelName;
      for (const metric of ['tokens', 'cost', 'credits']) {
        if (known(entry[metric])) row[metric] = (row[metric] ?? 0) + entry[metric];
      }
      row.tokenPartial ||= !known(entry.tokens) || entry.tokenPartial;
      row.costPartial ||= !known(entry.cost) || entry.costPartial;
      row.creditsPartial ||= !known(entry.credits) || entry.costPartial;
      row.estimated ||= known(entry.cost) && entry.estimated;
    }
    // By agent, the main account first, then by model.
    const fields = row => [row.agent, row.account || '', row.model];
    return [...groups.values()].sort((a, b) => fields(a).reduce((order, value, i) => order || value.localeCompare(fields(b)[i]), 0));
  }
}

module.exports = { UsageStatistics };
