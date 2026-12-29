'use strict';

const { summaryEntry } = require('./review-targets');

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { codexEstimate } = require('./pricing');
const { number, sum, workerLog, reviewUsage } = require('./review-workers');

function tokens(usage, claude = false) {
  if (!usage || typeof usage !== 'object') return null;
  // Codex input already includes cached input; reasoning is part of output.
  return sum((claude ? ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'] :
    ['input_tokens', 'output_tokens']).map(key => number(usage[key])));
}

// Claude's result.usage covers the main conversation only. modelUsage covers
// the whole session, subagents included, like its total_cost_usd.
function sessionTokens(modelUsage) {
  return sum(Object.values(modelUsage || {}).flatMap(model =>
    ['inputTokens', 'outputTokens', 'cacheCreationInputTokens', 'cacheReadInputTokens'].map(key => number(model?.[key]))));
}

function recordAugmentBill(worker, bill) {
  if (!bill?.transaction_id) return;
  const cost = bill.usage_unit === 2 && typeof bill.cost_usd === 'string' && bill.cost_usd.trim()
    ? number(Number(bill.cost_usd)) : null;
  const credits = bill.usage_unit === 1 ? number(bill.credits_consumed) : null;
  if (cost !== null || credits !== null) worker.augmentBills.set(bill.transaction_id, { cost, credits });
}

function updateAugmentTotals(worker, subCost = 0, subCredits = 0) {
  const requests = [...worker.augmentRequests.values()];
  worker.tokens = sum(requests) ?? worker.tokens;
  worker.augmentMissingUsage = requests.includes(null);
  const bills = [...worker.augmentBills.values()];
  const cost = sum(bills.map(b => b.cost)), credits = sum(bills.map(b => b.credits));
  if (cost !== null) worker.costUsd = cost + subCost;
  if (credits !== null) worker.credits = credits + subCredits;
}

function augmentMessage(worker, message) {
  const usage = message.usage;
  const total = number(usage?.totalTokens) ??
    sum(['input', 'output', 'cacheRead', 'cacheWrite'].map(key => number(usage?.[key])));
  const id = message.requestId ?? message.responseId ?? message.timestamp ?? Symbol();
  if (total !== null || !worker.augmentRequests.has(id)) worker.augmentRequests.set(id, total);
  recordAugmentBill(worker, message.billingMetadata);
  updateAugmentTotals(worker);
}

const inputTokens = usage => tokens({ ...usage, output_tokens: 0 }, true);

// Claude streams Agent calls, replies and their children in the same log.
// Retain the lens names and counters only, never prompts or tool output.
function claudeEvent(worker, event) {
  const at = Number.isFinite(Date.parse(event.timestamp)) ? event.timestamp : new Date().toISOString();
  const parent = worker.subagents.get(event.parent_tool_use_id);
  const message = event.message;
  for (const block of Array.isArray(message?.content) ? message.content : []) {
    if (block.type === 'tool_use' && ['Agent', 'Task'].includes(block.name) &&
        block.input?.subagent_type === 'lens' && block.id && !worker.subagents.has(block.id)) {
      const label = /^\s*Lens(?:es)?:\s*(.+)$/im.exec(block.input.prompt)?.[1] || block.input.description || '';
      const names = label.match(/\b(?:concurrency|lifecycle|data|semantics|build)\b/gi);
      worker.subagents.set(block.id, { name: names?.join('-').toLowerCase() || String(worker.subagents.size + 1),
        state: 'running', startedAt: at, messages: new Map() });
    } else if (block.type === 'tool_result') {
      const lens = worker.subagents.get(block.tool_use_id);
      // Started in the background, it answers at once and works on.
      if (!lens || event.tool_use_result?.status === 'async_launched') continue;
      // A lens cut off by a server error, a limit or a lost connection answers
      // with what it had, not marked as an error and even as completed. Only
      // the notification before that answer says that it failed.
      lens.state = block.is_error || lens.state === 'failed' ? 'failed' : 'completed';
      lens.finishedAt = at;
      // totalTokens is the lens's last reply, not its total. Claude does not
      // stream that reply, so add it to the others unless it was seen.
      const usage = event.tool_use_result?.usage;
      const last = tokens(usage, true) ?? number(event.tool_use_result?.totalTokens);
      if (last !== null && (!usage || inputTokens(usage) !== lens.lastInput)) lens.messages.set('last reply', last);
      lens.costUsd = number(event.tool_use_result?.totalCostUSD) ?? lens.costUsd;
    }
  }
  if (event.type === 'assistant' && message?.id && message.usage) {
    const count = tokens(message.usage, true);
    (parent?.messages || worker.mainMessages).set(message.id, count);
    if (parent) parent.lastInput = inputTokens(message.usage);
  }
  if (event.type === 'system' && event.tool_use_id) {
    const lens = worker.subagents.get(event.tool_use_id);
    if (!lens) return;
    if (event.subtype === 'task_notification') {
      lens.state = event.status === 'completed' ? 'completed' : 'failed';
      lens.finishedAt = at;
    }
  }
  if (parent && event.type === 'result') {
    parent.state = event.is_error ? 'failed' : 'completed';
    parent.finishedAt = at;
    parent.tokens = tokens(event.usage, true) ?? parent.tokens;
    parent.costUsd = number(event.total_cost_usd) ?? parent.costUsd;
  }
}

class JsonlReader {
  constructor(consume, consumeText) { this.consume = consume; this.consumeText = consumeText; this.offset = 0; this.pending = Buffer.alloc(0); this.discarding = false; }
  async readAvailable(file, final) {
    let stat = await this.read(file);
    const end = stat.size;
    while (final && this.offset < Math.min(end, stat.size)) stat = await this.read(file);
    return stat;
  }
  async read(file) {
    const handle = await fs.open(file, 'r');
    try {
      const stat = await handle.stat();
      if (stat.size < this.offset) { this.offset = 0; this.pending = Buffer.alloc(0); this.discarding = false; }
      // Bound work per refresh; never reread a growing multi-megabyte log.
      const buffer = Buffer.alloc(Math.min(stat.size - this.offset, 4 * 1024 * 1024));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, this.offset);
      this.offset += bytesRead;
      let data = Buffer.concat([this.pending, buffer.subarray(0, bytesRead)]);
      let start = 0, end;
      while ((end = data.indexOf(10, start)) !== -1) {
        if (!this.discarding) {
          const line = data.subarray(start, end).toString('utf8');
          try { this.consume(JSON.parse(line)); } catch { this.consumeText?.(line); }
        }
        this.discarding = false;
        start = end + 1;
      }
      this.pending = Buffer.from(data.subarray(start));
      if (this.pending.length > 8 * 1024 * 1024) { this.pending = Buffer.alloc(0); this.discarding = true; }
      return stat;
    } finally { await handle.close(); }
  }
}

class LiveUsage {
  constructor(run, { codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
    augmentHome = path.join(os.homedir(), '.augment'), claudeMetrics } = {}) {
    this.run = run;
    this.directory = path.join(run.directory, 'artifacts');
    this.codexHome = codexHome;
    this.augmentHome = augmentHome;
    this.claudeMetrics = claudeMetrics;
    this.workers = new Map();
    this.sessions = new Map();
    this.lastActivityAt = null;
  }

  worker(log) {
    const worker = { tokens: null, costUsd: null, credits: null,
      ...log, subagents: new Map(), mainMessages: new Map(),
      augmentRequests: new Map(), augmentBills: new Map() };
    worker.reader = new JsonlReader(event => {
      if (event.type === 'thread.started' && /^[a-f0-9-]{36}$/.test(event.thread_id)) worker.threadId = event.thread_id;
      if (event.type === 'system' && event.subtype === 'init') worker.sessionId = event.session_id;
      if (event.type === 'rate_limit_event') {
        const info = event.rate_limit_info || {};
        const windows = info.unifiedWindows || (info.rateLimitType ? { [info.rateLimitType]: info } : {});
        const limits = Object.entries(windows).flatMap(([key, window]) => {
          const minutes = { five_hour: 300, seven_day: 10080 }[key];
          const used = number(window?.utilization);
          return minutes && used !== null ? [{ minutes, usedPercent: used * 100, resetsAt: number(window.resetsAt) }] : [];
        });
        if (limits.length) worker.limits = { windows: limits, observedAt: new Date().toISOString() };
      }
      if (this.run.agent === 'claude') {
        claudeEvent(worker, event);
        if (event.parent_tool_use_id) return;
      }
      if (event.type === 'turn.completed') {
        worker.tokens = tokens(event.usage);
        if (this.run.agent === 'codex') {
          const model = worker.lens ? this.run.lensModel || this.run.model : this.run.model;
          worker.turnEstimate = codexEstimate(model, event.usage);
        }
      }
      if (['turn.completed', 'billing', 'result'].includes(event.type)) worker.outcome = event.is_error ? 'failed' : 'completed';
      if (event.type === 'turn.failed') worker.outcome = 'failed';
      // Auggie 1.x repeats messages in turn_end and agent_end. Only the
      // completed assistant message contributes usage for this request.
      if (this.run.agent === 'auggie' && event.type === 'message_end' && event.message?.role === 'assistant') {
        augmentMessage(worker, event.message);
      }
      if (this.run.agent === 'auggie' && event.type === 'billing') {
        const total = number(event.total_cost);
        if (total !== null && event.usage_unit === 'usd') worker.finalCostUsd = total;
        if (total !== null && event.usage_unit === 'credits') worker.finalCredits = total;
        if (number(event.sub_agent_cost) > 0) worker.augmentPartial = true;
      }
      if (event.type === 'result') {
        worker.tokens = tokens(event.usage, true) ?? worker.tokens;
        worker.sessionTokens = sessionTokens(event.modelUsage) ?? worker.sessionTokens;
        worker.costUsd = number(event.total_cost_usd) ?? worker.costUsd;
        if (event.billing?.usage_unit === 'usd') worker.costUsd = number(event.billing.total_cost);
        if (event.billing?.usage_unit === 'credits') worker.credits = number(event.billing.total_cost);
        worker.finalCostUsd = worker.costUsd;
        worker.finalCredits = worker.credits;
      }
    }, line => {
      if (this.run.agent !== 'auggie') return;
      // Anchor to this worker's own saved conversation, not the latest global session.
      const match = line.match(/^\d{4}-\d\d-\d\d .*\[info\] 'SessionManager': Session saved: ([a-f0-9-]{36})\s*$/) ||
        line.match(/^\d{4}-\d\d-\d\d .*\[info\] 'Setup-agentRuntime': Task manager initialized .* for conversation: ([a-f0-9-]{36})\s*$/);
      if (match && !worker.augmentSessionId) worker.augmentSessionId = match[1];
    });
    return worker;
  }

  codexSession(threadId, lens) {
    if (this.sessions.has(threadId)) return this.sessions.get(threadId);
    const thread = { threadId, model: (lens && this.run.lensModel) || this.run.model, previousUsage: {} };
    thread.sessionReader = new JsonlReader(event => {
      if (event.type === 'turn_context' && typeof event.payload?.model === 'string') thread.model = event.payload.model;
      if (event.type === 'event_msg' && event.payload?.type === 'token_count') {
        const usage = event.payload.info?.total_token_usage;
        thread.sessionTokens = tokens(usage) ?? thread.sessionTokens;
        if (usage && tokens(usage) !== tokens(thread.previousUsage)) {
          const delta = Object.fromEntries(['input_tokens', 'cached_input_tokens', 'output_tokens'].map(key =>
            [key, Math.max(0, (number(usage[key]) || 0) - (number(thread.previousUsage[key]) || 0))]));
          const cost = codexEstimate(thread.model, delta, {
            longContext: (event.payload.info?.last_token_usage?.input_tokens || 0) > 272000,
          });
          if (cost !== null) thread.estimatedCostUsd = (thread.estimatedCostUsd || 0) + cost;
          else thread.estimateIncomplete = true;
          thread.previousUsage = usage;
        }
        const rate = event.payload.rate_limits;
        if (rate) {
          const windows = [rate.primary, rate.secondary].filter(w => number(w?.used_percent) !== null && number(w?.window_minutes) !== null)
            .map(w => ({ minutes: w.window_minutes, usedPercent: w.used_percent, resetsAt: number(w.resets_at) }));
          if (windows.length) thread.limits = { windows, observedAt: event.timestamp || new Date().toISOString() };
        }
      }
    });
    this.sessions.set(threadId, thread);
    return thread;
  }

  async augmentSession(worker) {
    if (!worker.augmentSessionId) return;
    const file = path.join(this.augmentHome, 'sessions', `${worker.augmentSessionId}.json`);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 32 * 1024 * 1024 || stat.mtimeMs === worker.augmentMtime) return;
    const session = JSON.parse(await fs.readFile(file, 'utf8'));
    if (session.sessionId !== worker.augmentSessionId || !Array.isArray(session.chatHistory)) return;
    // Keep prior request totals across history compaction and deduplicate repeated nodes.
    for (const entry of session.chatHistory) {
      const exchange = entry.exchange;
      if (!exchange?.request_id) continue;
      for (const node of exchange.response_nodes || []) {
        if (node.type === 10 && node.token_usage) {
          const value = tokens(node.token_usage, true);
          if (value !== null) worker.augmentRequests.set(exchange.request_id, value);
        }
        if (node.type === 9) recordAugmentBill(worker, node.billing_metadata);
      }
    }
    updateAugmentTotals(worker, number(session.subAgentCostUsd) ?? 0, number(session.subAgentCreditsUsed) ?? 0);
    worker.augmentPartial = (session.subAgentCostUsd || session.subAgentCreditsUsed || 0) > 0 ||
      session.chatHistory.some(entry => entry.exchange?.request_nodes?.some(node => node.history_summary_node));
    worker.augmentMtime = stat.mtimeMs;
    this.lastActivityAt = Math.max(this.lastActivityAt || 0, stat.mtimeMs);
  }

  async sessionFile(worker) {
    if (worker.sessionFile) return worker.sessionFile;
    if (!worker.threadId || Date.now() - (worker.searchedAt || 0) < 10000) return undefined;
    worker.searchedAt = Date.now();
    const dates = new Set();
    for (const time of [Date.parse(this.run.startedAt), Date.now()]) {
      for (const offset of [-86400000, 0, 86400000]) dates.add(new Date(time + offset).toISOString().slice(0, 10).replaceAll('-', '/'));
    }
    for (const date of dates) {
      const directory = path.join(this.codexHome, 'sessions', date);
      const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
      const match = entries.find(e => e.isFile() && e.name.endsWith(`-${worker.threadId}.jsonl`));
      if (match) { worker.sessionFile = path.join(directory, match.name); return worker.sessionFile; }
    }
    return undefined;
  }

  async poll({ final = false } = {}) {
    const entries = await fs.readdir(this.directory, { withFileTypes: true }).catch(() => []);
    const current = [], seenThreads = new Set();
    for (const entry of entries) {
      const log = entry.isFile() && workerLog(entry.name);
      if (!log) continue;
      const file = path.join(this.directory, entry.name);
      try {
        // lreview may replace a log on retry, or rename a before-lenses
        // pass to the main log when Codex finishes without pausing.
        const stat = await fs.lstat(file);
        if (!stat.isFile()) continue;
        let worker = this.workers.get(entry.name);
        if (!worker || worker.ino !== stat.ino || worker.reader.offset > stat.size) {
          worker = this.worker({ ...log, ino: stat.ino, startedAt: new Date(stat.birthtimeMs || stat.mtimeMs).toISOString() });
          this.workers.set(entry.name, worker);
        }
        current.push(worker);
        if (worker.reader.offset < stat.size) {
          const previousLimits = worker.limits;
          await worker.reader.readAvailable(file, final);
          worker.backlog = worker.reader.offset < stat.size;
          worker.lastActivityAt = new Date(stat.mtimeMs).toISOString();
          if (worker.limits && worker.limits !== previousLimits) worker.limits.observedAt = worker.lastActivityAt;
          this.lastActivityAt = Math.max(this.lastActivityAt || 0, stat.mtimeMs);
        }
        if (this.run.agent === 'codex' && worker.threadId) {
          const thread = this.codexSession(worker.threadId, worker.lens);
          worker.session = thread;
          if (seenThreads.has(worker.threadId)) continue;
          seenThreads.add(worker.threadId);
          const session = await this.sessionFile(thread);
          if (session) {
            const sessionStat = await thread.sessionReader.readAvailable(session, final);
            thread.sessionBacklog = sessionStat.size > thread.sessionReader.offset;
            this.lastActivityAt = Math.max(this.lastActivityAt || 0, sessionStat.mtimeMs);
          }
        }
        if (this.run.agent === 'auggie') await this.augmentSession(worker);
      } catch { /* Missing session telemetry must not interrupt the review. */ }
    }
    let summary = {};
    try {
      const file = path.join(this.directory, 'summary.json');
      const stat = await fs.lstat(file);
      if (stat.isFile() && stat.size < 16 * 1024 * 1024) summary = JSON.parse(await fs.readFile(file, 'utf8'));
    } catch { /* Not created yet, or being replaced. */ }
    const done = this.run.commits.flatMap(key => {
      const entry = summaryEntry(summary || {}, key, this.run.gerritPatches);
      return entry ? [{...entry, target:key}] : [];
    });
    const limits = current.map(w => w.limits || w.session?.limits).filter(Boolean).sort((a, b) => b.observedAt.localeCompare(a.observedAt))[0];
    return { ...reviewUsage(this.run, current, done, this.claudeMetrics, final), limits,
      completed: new Set(done.map(e => e.target)).size, total: this.run.commits.length,
      lastActivityAt: this.lastActivityAt ? new Date(this.lastActivityAt).toISOString() : null,
      sampledAt: new Date().toISOString() };
  }
}

module.exports = { LiveUsage, JsonlReader, tokens };
