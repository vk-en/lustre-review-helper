'use strict';

const finite = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const window = (minutes, usedPercent, resetsAt, label) => finite(minutes) && minutes > 0 && finite(usedPercent) ?
  [{ minutes, usedPercent, resetsAt: finite(resetsAt) ? resetsAt : null, ...(label ? { label } : {}) }] : [];
const snapshot = (windows, spend) => {
  const observedAt = new Date().toISOString();
  return windows.length || spend ? { windows, ...(spend ? { spend: { ...spend, observedAt } } : {}), observedAt } : null;
};

function codexLimits(response) {
  const rate = response?.rateLimitsByLimitId?.codex || response?.rateLimits;
  return snapshot([rate?.primary, rate?.secondary].flatMap(w =>
    window(w?.windowDurationMins, w?.usedPercent, w?.resetsAt)));
}

// Claude reports money in minor units; these currencies have none.
const WHOLE_CURRENCIES = new Set(['JPY', 'KRW', 'VND']);

// Money billed this month on top of the plan, or instead of one. A null limit
// means that the user has no limit of their own, not that spending is
// unlimited: Claude does not report the limits of the organization or a group.
function claudeSpend(extra, now) {
  const currency = extra?.currency ?? 'USD';
  if (!finite(extra?.used_credits) || typeof currency !== 'string' || !/^[a-z]{3}$/i.test(currency)) return null;
  if (extra.monthly_limit !== null && !finite(extra.monthly_limit)) return null;
  const credits = extra.shows_credits === true;
  const units = credits || !WHOLE_CURRENCIES.has(currency.toUpperCase()) ? 100 : 1;
  const amount = minor => Math.round(minor) / units;
  const used = amount(extra.used_credits), limit = extra.monthly_limit === null ? null : amount(extra.monthly_limit);
  // The limit reached can also be a shared one, with personal money left.
  const reached = extra.spend_limit_reached === true || /_spend_(?:cap|limit)_reached$/.test(extra.disabled_reason) ||
    (limit !== null && used >= limit);
  // Claude can turn paid usage off once the limit is reached: still show why.
  if (!extra.is_enabled && (!reached || extra.user_disabled)) return null;
  // A zero limit allows only what the plan includes, so there is no spend to show.
  if (limit === 0 && !used) return null;
  // Monthly spend resets at 00:00 UTC on the first of each calendar month:
  // https://platform.claude.com/docs/en/manage-claude/spend-limits-api
  const date = new Date(now);
  return { used, limit, reached, currency: currency.toUpperCase(), ...(credits ? { credits } : {}),
    resetsAt: Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1) / 1000 };
}

function claudeLimits(response, now = Date.now()) {
  const rate = response?.rate_limits;
  // Account limits do not apply to API keys and cloud providers. Where they do
  // apply, their absence is a failed request: the last known ones stay.
  if (!rate && response?.rate_limits_available === false) return { windows: [], unsupported: true, observedAt: new Date().toISOString() };
  if (!rate && response?.rate_limits_available) throw new Error('Claude could not read the account limits.');
  const parse = (w, minutes, label) => window(minutes, w?.utilization,
    typeof w?.resets_at === 'string' ? Date.parse(w.resets_at) / 1000 : null, label);
  return snapshot([
    ...parse(rate?.five_hour, 300), ...parse(rate?.seven_day, 10080),
    ...(Array.isArray(rate?.model_scoped) ? rate.model_scoped.flatMap(w =>
      parse(w, 10080, `Weekly · ${w.model_name || w.model || 'model-specific'}`)) : []),
  ], claudeSpend(rate?.extra_usage, now));
}

// Keep account-wide limits separate from a review's token/cost statistics.
// Only numeric snapshots are retained; the clients handle their own credentials.
class AccountLimits {
  constructor(readers, changed, { interval = 60000, now = Date.now } = {}) {
    this.readers = readers; this.changed = changed; this.interval = interval; this.now = now;
    this.entries = new Map(); this.controllers = new Map(); this.disposed = false;
  }
  get(agent) { return { agent, ...this.entries.get(agent) }; }
  seed(agent, limits) {
    if (!this.readers[agent] || !limits?.windows?.length) return;
    const entry = this.entries.get(agent) || {};
    const observedAt = entry.snapshot?.observedAt || entry.checkedAt;
    if (!observedAt || Date.parse(limits.observedAt) > Date.parse(observedAt)) {
      // Reviews report time windows only, so the known spend stays.
      const spend = entry.snapshot?.spend;
      this.entries.set(agent, { ...entry, snapshot: { ...limits, ...(spend ? { spend } : {}) }, source: 'review' });
    }
  }
  async refresh(agent) {
    if (this.disposed || !this.readers[agent] || this.controllers.has(agent)) return;
    const entry = this.entries.get(agent) || {};
    if (entry.attemptedAt !== undefined && this.now() - entry.attemptedAt < this.interval) return;
    const controller = new AbortController(); this.controllers.set(agent, controller);
    this.entries.set(agent, { ...entry, loading: true, attemptedAt: this.now() }); this.changed();
    try {
      const result = await this.readers[agent]({ signal: controller.signal });
      if (!controller.signal.aborted) this.entries.set(agent, { snapshot: result, source: 'account', loading: false,
        checkedAt: new Date(this.now()).toISOString(), attemptedAt: this.now(), error: false });
    } catch {
      if (!controller.signal.aborted) this.entries.set(agent, { ...this.entries.get(agent), loading: false,
        attemptedAt: this.now(), error: true });
    } finally {
      if (this.controllers.get(agent) === controller) this.controllers.delete(agent);
      if (!this.disposed && !controller.signal.aborted) this.changed();
    }
  }
  invalidate(agent) {
    for (const key of agent ? [agent] : [...this.controllers.keys(), ...this.entries.keys()]) {
      this.controllers.get(key)?.abort(); this.controllers.delete(key); this.entries.delete(key);
    }
  }
  dispose() { this.disposed = true; this.invalidate(); }
}

module.exports = { codexLimits, claudeLimits, AccountLimits };
