'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { EventEmitter } = require('node:events');
const { resolveCommit, listCommits, readFileAtCommit, targetBranches, git } = require('./git');
const { BatchProgress } = require('./progress');
const { createAgentLauncher, executable } = require('./codex');
const { LiveUsage } = require('./telemetry');
const { startClaudeMetrics } = require('./claude-metrics');
const { subjects: reviewSubjects } = require('./history');
const { gerritTarget, summaryEntry, resultKey, reviewedBy } = require('./review-targets');
const { redact } = require('./redact');
const { packRun, saveRun, loadRun } = require('./run-store');
const { reviewSignature, signatures, signatureOf, signedReport } = require('./signature');
const { t } = require('./l10n');
const { repositoryProject, verifyPatchProjects } = require('./gerrit-project');

const ACTIVE = new Set(['running', 'cancelling']);
const SHUTDOWN = 'The review service is shutting down.';
const SHA = /^[a-f0-9]{40,64}$/;
const tickets = subjects => [...new Set(subjects.flatMap(subject => String(subject || '').match(/\b(?:EX|LU)-\d+\b/gi) || []).map(ticket => ticket.toUpperCase()))];

async function readJson(file) {
  const stat = await fs.stat(file);
  if (stat.size > 16 * 1024 * 1024) throw new Error('Review artifact is too large.');
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

// Some older runs have only part of their usage in run.json, and some of
// their worker logs may since have been deleted. Keep every saved total.
function recoverUsage(saved, found) {
  const result = { ...saved };
  if (result.tokens == null && found.tokens != null) {
    result.tokens = found.tokens;
    result.tokensPartial = found.tokensPartial;
  }
  if ((result.credits == null && found.credits != null) || (result.costUsd == null && found.costUsd != null)) {
    result.credits ??= found.credits;
    result.costUsd ??= found.costUsd;
    if (result.costPartial !== false) result.costPartial = found.costPartial;
  }
  return result;
}

async function artifactPath(directory, relative) {
  if (typeof relative !== 'string' || path.isAbsolute(relative)) throw new Error('Invalid artifact path.');
  const root = await fs.realpath(directory);
  const file = await fs.realpath(path.resolve(root, relative));
  if (!file.startsWith(root + path.sep)) throw new Error('Artifact escapes its review directory.');
  return file;
}

async function artifact(directory, relative) {
  return readJson(await artifactPath(directory, relative));
}

async function failureDetails(directory, relative) {
  if (!relative) return undefined;
  let handle;
  try {
    const file = await artifactPath(directory, relative);
    handle = await fs.open(file, 'r');
    const { size } = await handle.stat();
    const buffer = Buffer.alloc(Math.min(size, 65536));
    await handle.read(buffer, 0, buffer.length, Math.max(0, size - buffer.length));
    const lines = buffer.toString('utf8').split('\n');
    if (size > buffer.length) lines.shift(); // The first JSON event may be partial.
    let lastMessage;
    let lastError;
    for (const line of lines) {
      try {
        const event = JSON.parse(line);
        if (event.type === 'item.completed' && event.item?.type === 'agent_message') lastMessage = event.item.text;
        if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
          const text = event.message.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
          if (text) lastMessage = text;
        }
        if (event.type === 'result') {
          const errors = Array.isArray(event.errors) ? event.errors.filter(e => typeof e === 'string').join('\n') : '';
          if (errors || event.result) lastMessage = errors || event.result;
        }
        if (['turn.failed', 'error'].includes(event.type)) lastError = event.error?.message || event.message;
      } catch {
        if (/\bERROR\b|Error:/.test(line)) lastError = line;
      }
    }
    if (typeof lastMessage === 'string' && lastMessage.trim()) return lastMessage.trim().slice(-6000);
    if (typeof lastError === 'string') return lastError.trim().slice(-6000);
  } catch { /* Log diagnostics must never change the underlying review status. */ }
  finally { await handle?.close(); }
}

// The same patch, as lreview judges it: an identical range-diff, so a rebase
// alone is not a change.
async function samePatch(repo, earlier, sha) {
  if (earlier === sha) return true;
  try { return /^\s*1:\s+[0-9a-f]+\s+=\s+1:\s+[0-9a-f]+/.test(await git(repo, ['range-diff', '--no-color', '--creation-factor=999', `${earlier}^!`, `${sha}^!`])); }
  catch { return false; }
}

// The Gerrit project and branch each local commit is made for, saved with its
// review: later, more branches can hold its starting point, and its Change-Id
// can land on a neighbouring one. Only what is certain now is saved.
async function landingBranches(repo, commits) {
  const [branches, project] = await Promise.all([targetBranches(repo, commits).catch(() => new Map()), repositoryProject(repo).catch(() => undefined)]);
  return Object.fromEntries([...branches].map(([sha, branch]) => [sha, { ...(project ? { project } : {}), branch }]));
}

function reviewArguments(options, runDirectory) {
  const agent = options.agent || 'codex';
  const args = ['run', ...(!options.gerritPatches?.length ? ['--local'] : []), '--repo', options.repo, '--agent', agent,
    '--model', options.model, '--mode', options.mode, '--jobs', String(options.jobs),
    '--timeout', String(options.timeout), '--results-dir', path.join(runDirectory, 'artifacts'),
    '--worktrees-dir', path.join(runDirectory, 'worktrees')];
  // Do not let a review worker recursively call this same review service.
  // Include a valid transport even before the user has registered this MCP
  // server; an enabled=false-only table fails Codex config deserialization.
  if (agent === 'codex') args.push('--agent-arg=-c', '--agent-arg=mcp_servers.lreview_vscode={command="false",enabled=false}');
  else if (agent === 'claude') args.push('--agent-arg=--disallowedTools=mcp__lreview_vscode__*');
  if (options.effort) args.push('--effort', options.effort);
  // Full reviews now default to lenses, even with no TOML or env override.
  args.push(options.lenses && options.mode === 'full' ? '--lenses' : '--no-lenses');
  // The report starts a Claude session of its own. lreview writes it unless
  // told not to, and only for Gerrit changes.
  args.push(options.conflictReport && options.gerritPatches?.length ? '--conflicts' : '--no-conflicts');
  if (options.promptsDir) args.push('--prompts-dir', options.promptsDir);
  // A re-review after fixing findings looks only at what changed since then.
  if (options.since && !options.gerritPatches?.length) args.push('--since', options.since);
  return [...args, ...(options.gerritPatches?.length ? options.gerritPatches.map(p => p.url) : options.commits)];
}

// lreview never publishes by itself: the extension does, after its own checks.
// Lens-only settings are omitted when lenses are off.
async function writeReviewConfig(binary, file, cwd, env, lenses) {
  const sibling = path.join(path.dirname(await fs.realpath(binary)), 'python3');
  const python = await fs.access(sibling, fs.constants.X_OK).then(() => sibling,
    () => executable('python3.11').catch(() => 'python3'));
  const args = ['-I', path.join(__dirname, 'lreview-config.py')];
  if (lenses) args.push('--lenses');
  const { stdout } = await promisify(execFile)(python, args, {
    cwd, env, encoding: 'buffer', timeout: 10000, maxBuffer: 4 * 1024 * 1024,
  }).catch(error => {
    if (typeof error.code === 'string') throw error;
    // The saved error of a review: only where the file is wrong, not its text.
    const reason = /^tomllib\.TOMLDecodeError: (.{1,200})$/m.exec(String(error.stderr))?.[1];
    throw Object.assign(new Error(`Cannot read the lreview configuration, lreview-config.toml${reason ? `: ${reason}` : '.'}`), { details: redact(error.stderr) });
  });
  await fs.writeFile(file, stdout, { mode: 0o600, flag: 'wx' });
}

async function readFindings(directory, entry, { publishing = false } = {}) {
  const report = await artifact(directory, entry.json);
  const comments = [];
  const add = (file, item) => {
    if (typeof file !== 'string' || typeof item?.message !== 'string') throw new Error('Invalid inline comment.');
    comments.push({ file, line: Number.isInteger(item.line) && item.line > 0 ? item.line : 1,
      message: item.message, unresolved: item.unresolved !== false });
  };
  // The runner and Markdown renderer also accept a flat findings list.
  // Gerrit posting only reads comments, so reject a lossy conversion.
  if (report.findings != null && !Array.isArray(report.findings)) throw new Error('Invalid review findings.');
  if (report.findings?.length) {
    if (publishing || report.comments != null) throw new Error('Gerrit requires a review with comments.');
    for (const item of report.findings) add(item?.path, item);
  } else if (Array.isArray(report.comments)) {
    for (const item of report.comments) add(item?.path, item);
  } else if (report.comments && typeof report.comments === 'object') {
    for (const [file, items] of Object.entries(report.comments)) {
      if (!Array.isArray(items)) throw new Error('Invalid inline comments.');
      for (const item of items) add(file, item);
    }
  } else if (report.comments != null || !report.message?.trim()) throw new Error('Invalid review findings.');
  // The summary excludes resolved notes. An assessment alone is valid only
  // when the runner did not announce any actionable findings.
  if (Number.isInteger(entry.findings) && entry.findings > comments.filter(c => c.unresolved).length) {
    throw new Error('The review is missing findings reported by lreview.');
  }
  return { message: typeof report.message === 'string' ? report.message : '', comments };
}

async function artifactRoots(directory) {
  const runs = path.join(directory, 'runs');
  if (!(await fs.lstat(runs).catch(() => null))?.isDirectory()) return [''];
  const folders = await fs.readdir(runs, { withFileTypes: true }).catch(() => []);
  return [...folders.filter(d => d.isDirectory()).map(d => path.join('runs', d.name)), ''];
}

// The success line comes after lreview wrote the individual report, but
// before it copies runs/<id>/ to the top level and publishes summary.json.
// Only inspect this extension run, and only after a positive completion.
async function finishedResult(run, key, slug, item) {
  if (!/^[\w.-]+$/.test(slug)) return;
  const directory = path.join(run.directory, 'artifacts');
  const patch = run.gerritPatches?.find(p => p.id === key);
  const tag = run.mode === 'light' ? '-light' : '';
  for (const root of await artifactRoots(directory)) {
    const mdDir = path.join(root, 'markdown');
    const names = await artifactPath(directory, mdDir).then(folder => fs.readdir(folder)).catch(() => []);
    const name = names.find(file => patch ?
      file.startsWith(patch.number + '_') && file.endsWith(`_ps${patch.patchset}${tag}.md`) :
      file.startsWith(slug + '_') && file.endsWith(tag + '.md'));
    const markdown = name && path.join(mdDir, name);
    const metadata = await artifact(directory, path.join(root, `review-metadata-${slug}${tag}.json`)).catch(() => null);
    const sha = patch ? patch.revision || metadata?.sha : key;
    // Older Gerrit patchsets may have no revision until summary.json.
    // Preserve the identified patch's report. Git and publication still
    // require a verified revision and must never fall back to HEAD.
    if (!sha && patch && !metadata?.sha) {
      if (!markdown) continue;
    } else if (!SHA.test(sha || '') || (SHA.test(metadata?.sha || '') && sha !== metadata.sha)) continue;
    const result = { sha, ...(patch ? { target: key } : {}), subject: run.subjects.find(c => c.sha === key)?.subject,
      status: item.state, severity: item.severity, duration: item.duration, costUsd: item.costUsd,
      markdown, message: '', comments: [] };
    if (item.state === 'findings') {
      const json = path.join(root, `gerrit-review-${slug}${tag}.json`);
      try { Object.assign(result, await readFindings(directory, { json, findings: item.findings })); }
      catch { continue; }
    } else if (!markdown && !metadata) continue;
    if (markdown) await artifactPath(directory, markdown);
    return result;
  }
}

// What became of the conflicts report; lreview's own error text stays in the log.
// clean: it was asked for, and there was nothing to resolve.
function conflictReport(record) {
  if (record?.status === 'clean') return { clean: true };
  if (!['report', 'failed', 'error'].includes(record?.status)) return;
  const text = record.status === 'report' && typeof record.report === 'string' ? record.report.trim() : '';
  return { ...(text ? { text } : { failed: true }), costUsd: Number.isFinite(record.cost_usd) ? record.cost_usd : null };
}

const successful = result => ['clean', 'findings'].includes(result?.status);

async function collectResults(directory, commits, patches = [], missingStatus = 'failed', saved = []) {
  let summary;
  try {
    summary = await artifact(directory, 'summary.json');
    if (!summary || typeof summary !== 'object' || Array.isArray(summary)) throw new Error('Invalid lreview summary.');
  } catch (error) {
    if (!saved.some(successful)) throw error;
    summary = {};
  }
  const results = [];
  for (const key of commits) {
    const entry = summaryEntry(summary, key, patches);
    const previous = saved.find(r => resultKey(r) === key && successful(r));
    if (!entry) {
      results.push(previous || { target: key, sha: SHA.test(key) ? key : undefined, status: missingStatus,
        error: `lreview produced no result for ${key}. See the run log.`, message: '', comments: [] });
      continue;
    }
    const sha = entry.sha;
    const result = { sha, ...(key !== sha ? {target:key} : {}), subject: entry.subject, status: entry.status,
      severity: entry.severity, error: entry.error, tokens: entry.tokens, costUsd: entry.cost_usd,
      ...Object.fromEntries(['agent', 'model', 'effort'].filter(name => typeof entry[name] === 'string' && entry[name]).map(name => [name, entry[name]])),
      ...(Object.hasOwn(entry, 'lenses') ? { lenses: typeof entry.lenses === 'string' ? entry.lenses : null } : {}),
      duration: entry.duration_s, message: '', comments: [] };
    if (previous && (previous.sha === sha || !previous.sha) && previous.markdown) result.markdown = previous.markdown;
    if (previous?.sha === sha && previous.conflicts) result.conflicts = previous.conflicts;
    if (previous?.sha === sha) for (const field of ['signature', 'fullSignature', 'signedInFull']) if (previous[field]) result[field] = previous[field];
    const report = conflictReport(entry.conflicts);
    if (report) result.conflictReport = report;
    if (entry.status === 'findings') {
      try { Object.assign(result, await readFindings(directory, entry)); }
      catch (error) {
        // A missing or malformed sibling report cannot invalidate the batch.
        if (previous?.sha === sha && previous.status === entry.status &&
            !(entry.findings > (previous.comments || []).filter(c => c.unresolved !== false).length)) Object.assign(result, previous);
        else Object.assign(result, { status: 'failed', error: error.message });
      }
    } else if (entry.status !== 'clean') {
      result.diagnostic = await failureDetails(directory, entry.log);
    }
    results.push(result);
  }
  return results;
}

// The files of some reviews of a batch: their JSON, Markdown, log and telemetry.
async function removeArtifacts(directory, patterns) {
  if (!(await fs.lstat(directory).catch(() => null))?.isDirectory()) return;
  for (const root of await artifactRoots(directory)) {
    for (const subdir of ['', 'markdown']) {
      const folder = path.join(directory, root, subdir);
      if (!(await fs.lstat(folder).catch(() => null))?.isDirectory()) continue;
      const files = await fs.readdir(folder, { withFileTypes: true }).catch(() => []);
      for (const file of files) {
        if (file.isFile() && patterns.some(pattern => pattern.test(file.name))) {
          await fs.unlink(path.join(folder, file.name)).catch(() => {});
        }
      }
    }
  }
}

class ReviewService extends EventEmitter {
  // account(agent): the account a review of this agent would use now, when it is
  // not the main sign-in. settings() returns the same one: base is the whole
  // environment for its processes, environment the changes its launcher makes.
  constructor({ storage, settings, discoverModels, findConflicts, account = () => undefined, signature = (run, full) => reviewSignature('', run, full), spawnProcess = spawn }) {
    super();
    this.storage = storage;
    this.settings = settings;
    this.signature = signature;
    this.discoverModels = discoverModels;
    this.account = account;
    this.findConflicts = findConflicts;
    this.spawnProcess = spawnProcess;
    this.repositories = [];
    this.runs = new Map();
    this.children = new Map();
    this.starting = false;
    this.modelCache = new Map();
    this.pendingWrites = Promise.resolve();
    // Saved runs of an earlier version that are not loaded: the files.
    this.tooLarge = [];
    this.disposed = false;
  }

  // The run is signed when it starts. A result another agent wrote, or one
  // without the lens reviewers, gets a signature of its own that says so.
  signResults(run) {
    let added = false;
    for (const result of run.results || []) {
      const own = reviewedBy(run, result);
      if (result.signature || !successful(result) || !own.fallbackFrom && (own.lenses ?? !!run.lenses) === !!run.lenses) continue;
      Object.assign(result, signatures(this.signature, { ...run, ...own }));
      added = true;
    }
    return added;
  }

  signatureOf(id, key) {
    const run = this.runs.get(id);
    return signatureOf(run, run.results?.find(result => resultKey(result) === key));
  }

  // Which of its signatures a review is published with: the full one without a
  // click, the one of the settings with it. The others of its batch keep theirs.
  // Saved with the run by the caller.
  signInFull(id, key, full) {
    const result = this.runs.get(id).results?.find(result => resultKey(result) === key);
    if (full && result) result.signedInFull = true; else delete result?.signedInFull;
  }

  async initialize() {
    await fs.mkdir(this.storage, { recursive: true, mode: 0o700 });
    for (const name of await fs.readdir(this.storage)) {
      if (!/^[a-f0-9-]{36}$/.test(name)) continue;
      try {
        const { run, lost, earlier } = await loadRun(path.join(this.storage, name));
        if (run.id !== name || !Array.isArray(run.commits) || !run.commits.every(s => SHA.test(s) ||
          run.gerritPatches?.some(p => gerritTarget(p).id === s))) continue;
        // The first extension releases only supported Codex and omitted agent.
        run.agent ||= 'codex';
        const interrupted = ACTIVE.has(run.status);
        if (interrupted) {
          run.status = 'interrupted';
          run.error = 'VS Code closed before this review finished. Inspect its log before running it again.';
        }
        if (['failed', 'interrupted', 'cancelled'].includes(run.status)) {
          try { run.results = await collectResults(path.join(this.storage, name, 'artifacts'), run.commits, run.gerritPatches, run.status, run.results); }
          catch { /* Keep saved results if artifacts were removed or are incomplete. */ }
          // Once: the signature must not follow later changes of the settings.
          if (interrupted && this.signResults(run)) await this.persist(run).catch(() => {});
        }
        // Older run.json files dropped unresolved. Recover it from the original
        // report when available, including when only part of a batch survives.
        const legacy = (run.results || []).filter(result => result.comments?.some(comment => comment.unresolved === undefined) ||
          (result.status === 'findings' && result.comments?.length === 0));
        if (legacy.length) {
          const directory = path.join(this.storage, name, 'artifacts');
          const summary = await artifact(directory, 'summary.json').catch(() => ({}));
          for (const result of legacy) {
            const entry = summaryEntry(summary, resultKey(result), run.gerritPatches);
            if (entry && entry.sha === result.sha && entry.status === 'findings') {
              try {
                const found = await readFindings(directory, entry);
                result.comments = found.comments;
                if (lost.includes(result)) { result.message = found.message; lost.splice(lost.indexOf(result), 1); }
                continue;
              }
              catch { /* Keep the saved comments if the original report is gone. */ }
            }
            for (const comment of result.comments) {
              comment.unresolved ??= !/^\s*(?:\*\*)?\(\w+\)(?:\*\*)?\s+(?:\*\*)?UPSTREAM:/i.test(comment.message);
            }
          }
        }
        if (run.agent === 'auggie' && !ACTIVE.has(run.status) && run.usage?.tokens == null) {
          try {
            const usage = await new LiveUsage({ ...run, directory: path.join(this.storage, name) }).poll({ final: true });
            if (usage.tokens !== null || usage.credits !== null || usage.costUsd !== null) {
              run.usage = recoverUsage(run.usage, usage);
              run.usage.byCommit = { ...run.usage.byCommit };
              for (const [key, measured] of Object.entries(usage.byCommit)) {
                run.usage.byCommit[key] = recoverUsage(run.usage.byCommit[key], measured);
              }
            }
          } catch { /* Older session files may have been removed. */ }
        }
        // Not a review without findings, and not a failed one, which would be cleaned up with its report.
        for (const result of lost) {
          if (result.status === 'findings') result.comments = [{ file: '/COMMIT_MSG', line: 1, message: 'The saved findings of this review cannot be read. Open its report.', unresolved: true }];
        }
        this.runs.set(name, run);
        if (earlier) await this.persist(run).catch(() => {});
      } catch (error) {
        // An incomplete metadata write must not prevent extension activation.
        if (error.tooLarge) this.tooLarge.push(error.tooLarge);
      }
    }
  }

  setRepositories(repos) {
    this.repositories = [...new Set(repos)].map(repo => ({
      id: crypto.createHash('sha256').update(repo).digest('hex').slice(0, 16),
      path: repo, name: path.basename(repo),
    }));
  }

  repository(id) {
    const repo = id ? this.repositories.find(r => r.id === id || r.path === id) :
      (this.repositories.length === 1 ? this.repositories[0] : undefined);
    if (!repo) throw new Error('Choose one of the open workspace repositories. Use list_repositories to find its id.');
    return repo;
  }

  commits(repository, limit = 30) { return listCommits(this.repository(repository).path, limit); }

  // Each account has a catalog of its own: a plan decides what it may use.
  // account: null is the main sign-in.
  async models(refresh = false, agent = 'codex', account = this.account(agent)) {
    if (!['codex', 'claude', 'auggie'].includes(agent)) throw new Error('Review agent must be codex, claude or auggie.');
    const key = account ? `${agent}:${account}` : agent;
    const cached = this.modelCache.get(key);
    if (!refresh && cached && Date.now() - cached.time < 300000) return cached.models;
    const models = await this.discoverModels(agent, account || undefined);
    this.modelCache.set(key, { time: Date.now(), models });
    return models;
  }

  history(repository, limit = 30) {
    return [...this.runs.values()].filter(r => !repository || r.repository === repository)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, limit)
      .map(({ log, results, ...run }) => ({ ...run, subjects: reviewSubjects({ ...run, results }),
        tickets: run.tickets || tickets((results || []).map(result => result.subject)) }));
  }

  get(id) {
    const run = this.runs.get(id);
    if (!run) throw new Error('Unknown review id.');
    // A removed workspace is no longer accessible to the bridge.
    this.repository(run.repository);
    return structuredClone(run);
  }

  persist(run) {
    const packed = packRun(run), directory = path.join(this.storage, run.id);
    this.pendingWrites = this.pendingWrites.catch(() => {}).then(() => saveRun(directory, packed));
    return this.pendingWrites;
  }

  async start(input) {
    if (this.disposed) throw new Error(SHUTDOWN);
    if (this.starting || this.children.size || [...this.runs.values()].some(r => ACTIVE.has(r.status))) {
      throw new Error(t('A review batch is already running. Wait for it or cancel it first.'));
    }
    this.starting = true;
    // Until its process is among the children, dispose() finds the review here.
    const stop = new AbortController();
    const done = this.launch(input, stop.signal).finally(() => { this.starting = false; this.preparing = undefined; });
    this.preparing = { stop, done };
    return done;
  }

  async launch(input, signal) {
    let preparedRun;
    let metrics;
    // The agents' CLIs can take long to answer; a closing window does not wait for them.
    const unlessStopped = promise => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      if (signal.aborted) reject(signal.reason);
      promise.then(resolve, reject);
    });
    try {
      const repo = this.repository(input.repository);
      if (input.gerritPatches !== undefined && !Array.isArray(input.gerritPatches)) throw new Error('Invalid Gerrit patch selection.');
      const patches = (input.gerritPatches || []).map(gerritTarget);
      if (new Set(patches.map(p => p.number)).size !== patches.length) throw new Error('Select each Gerrit change only once.');
      if (patches.length) await verifyPatchProjects(repo.path, patches);
      const refs = input.commits || (patches.length ? [] : ['HEAD']);
      if (!Array.isArray(refs) || refs.length + patches.length < 1 || refs.length + patches.length > 200) throw new Error('Choose 1–200 commits or Gerrit patches.');
      const localCommits = [...new Set(await Promise.all(refs.map(ref => resolveCommit(repo.path, ref))))];
      let since;
      if (input.since !== undefined) {
        if (typeof input.since !== 'string' || patches.length || localCommits.length !== 1) throw new Error('since needs exactly one local commit to review.');
        since = await resolveCommit(repo.path, input.since);
        if (await samePatch(repo.path, since, localCommits[0])) throw new Error(`Nothing changed since ${since.slice(0, 12)}: no review is due.`);
      }
      const commits = [...localCommits, ...patches.map(p => p.id)];
      const subjects = localCommits.length ? (await git(repo.path, ['log', '--no-walk', '--format=%H%x00%s', ...localCommits, '--']))
        .trim().split('\n').map(line => { const [sha, subject] = line.split('\0'); return { sha, subject }; }) : [];
      subjects.push(...patches.map(p => ({sha:p.id, subject:p.subject})));
      const landsOn = localCommits.length ? await landingBranches(repo.path, localCommits) : {};
      const agent = input.agent || 'codex';
      if (!['codex', 'claude', 'auggie'].includes(agent)) throw new Error('Review agent must be codex, claude or auggie.');
      const settings = await unlessStopped(this.settings(agent));
      const models = await unlessStopped(this.models(false, agent, agent === 'claude' && settings.account?.id || null));
      const model = input.model ? models.find(m => m.id === input.model) : models.find(m => m.isDefault) || models[0];
      if (!model) throw new Error(t('The chosen model is absent from the {agent} catalog. Refresh the model list.', { agent }));
      const effort = input.effort || undefined;
      if (effort && !model.efforts.includes(effort)) throw new Error(t('This model does not support the selected reasoning effort.'));
      const mode = input.mode || settings.mode || 'full';
      if (!['full', 'light'].includes(mode)) throw new Error('Review mode must be full or light.');
      if (input.lenses !== undefined && typeof input.lenses !== 'boolean') throw new Error('lenses must be true or false.');
      const lenses = input.lenses === true;
      if (lenses && mode !== 'full') throw new Error(t('Lens review requires Full depth.'));
      if (!Number.isInteger(settings.jobs) || settings.jobs < 1 || settings.jobs > 10) throw new Error('Invalid parallel review count.');
      if (!Number.isInteger(settings.timeout) || settings.timeout < 60 || settings.timeout > 28800) throw new Error('Invalid review timeout.');
      const id = crypto.randomUUID();
      const directory = path.join(this.storage, id);
      // Pin the CLI to the binary used for discovery, preserving sibling helpers.
      // Claude Code runs under the chosen account wherever this review starts it.
      const account = settings.account && { id: settings.account.id, name: settings.account.name };
      const environment = settings.account?.environment || {};
      const launcher = tool => createAgentLauncher(settings[tool], path.join(directory, 'bin'), tool, tool === 'claude' ? environment : {});
      await launcher(agent);
      // For the conflicts report lreview runs `claude` and `gerrit` from PATH,
      // whichever agent reviews. settings.claude is missing when signed out.
      const wantReport = settings.conflictReport === true && patches.length > 0;
      const conflictReport = wantReport && !!settings.claude;
      if (conflictReport) {
        for (const tool of ['claude', 'gerrit']) {
          if (tool !== agent && settings[tool]) await launcher(tool);
        }
      }
      const run = { id, repository: repo.id, repo: repo.path, commits, subjects, tickets: tickets(subjects.map(c => c.subject)),
        ...(patches.length ? {gerritPatches:patches, localCommits} : {}), ...(since ? { since } : {}),
        ...(Object.keys(landsOn).length ? { landsOn } : {}),
        agent, ...(account && agent === 'claude' ? { account } : {}), ...(account && agent !== 'claude' && conflictReport ? { conflictAccount: account } : {}),
        model: model.id, modelName: model.name, effort, mode, lenses,
        ...(settings.lreviewVersion ? { lreviewVersion: settings.lreviewVersion } : {}), status: 'running', startedAt: new Date().toISOString(),
        source: ['mcp', 'panel'].includes(input.source) ? input.source : 'vscode', results: [], log: '',
        directory };
      preparedRun = run;
      Object.assign(run, signatures(this.signature, run));
      this.runs.set(id, run);
      await this.persist(run);
      if (agent === 'claude') {
        // Telemetry availability must never prevent a review from running.
        metrics = await startClaudeMetrics().catch(() => undefined);
      }
      // Nothing below waits before the run is among the children, which
      // dispose() and cancel() stop themselves.
      signal.throwIfAborted();
      const batches = [
        ...(localCommits.length ? [{commits:localCommits, ...(since ? { since } : {})}] : []),
        ...(patches.length ? [{gerritPatches:patches}] : []),
      ];
      const processOptions = {
        cwd: repo.path, stdio: ['ignore', 'pipe', 'pipe'],
        // lreview looks for the sessions of Claude Code in the folder of the account too.
        env: { ...(settings.account?.base || process.env), PATH: `${path.join(directory, 'bin')}${path.delimiter}${process.env.PATH || ''}`,
          NO_COLOR: '1', PYTHONUNBUFFERED: '1', LREVIEW_PROMPTS_UPDATE: 'off',
          LREVIEW_VSCODE_WORKER: '1',
          AUGMENT_DISABLE_AUTO_UPDATE: '1',
          // Prevent an inherited LREVIEW_EFFORT from defeating the UI selection.
          LREVIEW_EFFORT: effort || '', LREVIEW_LENSES: lenses ? '1' : '0',
          // Not --lens-plan: an lreview without that option would refuse to start.
          LREVIEW_LENS_PLAN: lenses && settings.lensPlan || '', ...metrics?.env },
      };
      let finish;
      const done = new Promise(resolve => { finish = resolve; });
      const active = { child: undefined, done, finishing: false, checks: new AbortController() };
      this.children.set(id, active);
      const telemetry = new LiveUsage(run, { claudeMetrics: metrics });
      let sampling;
      const sample = (final = false) => {
        if (!sampling) sampling = telemetry.poll({ final }).then(usage => {
          run.usage = usage;
          this.emit('changed', id);
        }).catch(() => {}).finally(() => { sampling = undefined; });
        return sampling;
      };
      const usageTimer = setInterval(sample, 1000);
      usageTimer.unref?.();
      // The open changes each patch collides with, found beside the review.
      // Git merges them for trial; no model runs.
      const conflicts = new Map();
      let reviewed = false;
      const addConflicts = () => {
        for (const result of run.results) {
          const found = conflicts.get(resultKey(result));
          if (found) result.conflicts = found;
        }
      };
      // Once the reviews end, only a patch with a report still needs its conflicts.
      const unchecked = () => patches.filter(patch => !conflicts.has(patch.id) &&
        (!reviewed || successful(run.results.find(result => resultKey(result) === patch.id))));
      const checkConflicts = async () => {
        const { signal } = active.checks;
        while (this.findConflicts && !signal.aborted && unchecked().length) {
          const [patch] = unchecked(), found = { checkedAt: new Date().toISOString() };
          try { found.data = await this.findConflicts(patch, repo.path, { signal }); }
          catch (error) { found.error = error.message; }
          if (signal.aborted) return;
          conflicts.set(patch.id, found);
          addConflicts();
          this.emit('changed', id);
        }
      };
      // Each review's state, from lreview's log as it arrives.
      let checkpoints = Promise.resolve();
      const progress = new BatchProgress(run, Date.now, (key, slug, item) => {
        checkpoints = checkpoints.then(async () => {
          const result = await finishedResult(run, key, slug, item);
          if (!result) return;
          run.results = run.results.filter(r => resultKey(r) !== key).concat(result);
          addConflicts();
          await this.persist(run);
          this.emit('report', id, key);
          this.emit('changed', id);
        }).catch(error => this.emit('log', { id, text: `Cannot save early report for ${key}: ${error.message}\n` }));
      });
      const log = chunk => {
        progress.feed(chunk);
        run.log = (run.log + chunk.toString()).slice(-32000);
        this.emit('log', { id, text: chunk.toString() });
        this.emit('changed', id);
      };
      const execute = async () => {
        let finalStatus;
        const configFile = path.join(directory, 'lreview-run.toml');
        const collect = async () => {
          await checkpoints;
          run.results = await collectResults(path.join(directory, 'artifacts'), commits, patches,
            run.status === 'cancelling' ? 'cancelled' : 'failed', run.results);
          this.signResults(run);
          addConflicts();
        };
        const checking = checkConflicts().catch(error => log(`Conflict check stopped: ${error.message}\n`));
        if (wantReport && !conflictReport) log('No conflicts report: Claude Code is not connected.\n');
        try {
          run.exitCode = 0;
          await writeReviewConfig(settings.lreview, configFile, repo.path, processOptions.env, lenses);
          processOptions.env.LREVIEW_CONFIG = configFile;
          // lreview's --local applies to the entire invocation. Keep local and
          // Gerrit inputs in consecutive batches sharing its merged manifest,
          // one usage tracker and one cancellable operation in the sidebar.
          for (const batch of batches) {
            if (run.status === 'cancelling') break;
            log(`\nReviewing ${batch.gerritPatches ? `${batch.gerritPatches.length} Gerrit patch(es)` : `${batch.commits.length} local commit(s)`}…\n`);
            const args = reviewArguments({ ...settings, ...batch, repo: repo.path, agent, model: model.id, effort, mode, lenses, conflictReport }, directory);
            const code = await new Promise((resolve, reject) => {
              let spawnError;
              const child = this.spawnProcess(settings.lreview, args, processOptions);
              active.child = child;
              child.stdout.on('data', log); child.stderr.on('data', log);
              child.on('error', error => { spawnError = error; });
              child.on('close', code => { active.child = undefined; spawnError ? reject(spawnError) : resolve(code); });
            });
            if (code !== 0) run.exitCode = code ?? 1;
            await sample();
          }
          try { await collect(); }
          catch (error) { if (run.status !== 'cancelling') throw error; }
          if (run.status === 'cancelling') finalStatus = 'cancelled';
          else if (run.exitCode !== 0 || !run.results.every(successful)) {
            finalStatus = 'failed';
            run.error = `One or more reviews failed (exit ${run.exitCode}). See individual results and the log.`;
          } else finalStatus = 'completed';
        } catch (error) {
          // Collect what finished before announcing the end: a watcher that
          // sees the final status must also see the results.
          const cancelled = run.status === 'cancelling';
          try { await collect(); }
          catch { /* No usable manifest yet; retain the original error. */ }
          finalStatus = cancelled ? 'cancelled' : 'failed';
          run.error = error.message;
          if (error.details) this.emit('log', { id, text: `${error.details}\n` });
        } finally {
          reviewed = true;
          if (run.status === 'cancelling' || !unchecked().length) active.checks.abort();
          await checking;
          clearInterval(usageTimer);
          await fs.unlink(configFile).catch(() => {});
          await sampling;
          await sample(true);
          await metrics?.dispose();
          // Polling clients can start another review as soon as they see a terminal status.
          active.finishing = true;
          const completion = {
            status: run.status === 'cancelling' ? 'cancelled' : finalStatus,
            finishedAt: new Date().toISOString(),
          };
          await this.persist({ ...run, ...completion }).catch(error => { run.error = `Cannot save review: ${error.message}`; });
          Object.assign(run, completion);
          this.children.delete(id);
          this.emit('changed', id);
          this.emit('finished', id);
          finish();
        }
      };
      void execute();
      this.emit('changed', id);
      return this.get(id);
    } catch (error) {
      await metrics?.dispose();
      if (preparedRun && !this.children.has(preparedRun.id)) {
        preparedRun.status = signal.aborted ? 'cancelled' : 'failed';
        preparedRun.error = error.message;
        preparedRun.finishedAt = new Date().toISOString();
        await this.persist(preparedRun).catch(() => {});
        this.emit('changed', preparedRun.id);
      }
      throw error;
    }
  }

  async cancel(id) {
    const run = this.runs.get(id);
    this.get(id);
    const active = this.children.get(id);
    if (active?.finishing) await active.done;
    else if (active && ACTIVE.has(run.status)) {
      run.status = 'cancelling';
      active.checks.abort();
      // lreview handles SIGINT by terminating its agent process groups and
      // persisting partial results. SIGTERM would leave those groups alive.
      active.child?.kill('SIGINT');
      await this.persist(run);
      this.emit('changed', id);
    } else if (this.starting && ACTIVE.has(run.status)) {
      // Still being prepared: its first process will not start.
      run.status = 'cancelling';
      this.emit('changed', id);
    }
    return this.get(id);
  }

  // Deletes reviews for good, as Reports & History keeps only successful
  // reviews of work still open: a whole run with its directory, or some
  // commits of a batch with their own artifacts. A running review stays.
  async discard(id, keys) {
    const run = this.runs.get(id);
    if (!run || ACTIVE.has(run.status) || this.children.has(id)) return false;
    const drop = new Set(keys.filter(key => run.commits.includes(key)));
    if (!drop.size) return false;
    const directory = path.join(this.storage, id);
    await this.pendingWrites.catch(() => {});
    if (run.commits.every(key => drop.has(key))) {
      this.runs.delete(id);
      await fs.rm(directory, { recursive: true, force: true });
      return true;
    }
    const keep = key => !drop.has(key);
    const patterns = [...drop].flatMap(key => {
      const patch = run.gerritPatches?.find(item => item.id === key);
      // Match the exact pinned ref, never a short SHA or patch number
      // appearing in another review's subject.
      const slug = patch ? `${patch.number}_ps${patch.patchset}` : `${key.slice(0, 40)}_${key.slice(0, 7)}`;
      const file = new RegExp(`^(?:(?:kreview|review-metadata|gerrit-review|conflicts|pre-existing|validation|refuted)-)?${slug}(?:[-.]|$)`);
      const report = patch ? new RegExp(`^${patch.number}_.*_ps${patch.patchset}(?:-light)?[.]md$`) :
        new RegExp(`^(?:${slug}_.*[.]md$|${key}(?:[. ]|$))`);
      return [file, report];
    });
    // Keep report ids and per-commit accounting stable when only one survives.
    run.batchSize ??= run.commits.length;
    run.commits = run.commits.filter(keep);
    run.results = (run.results || []).filter(result => keep(resultKey(result)));
    if (run.gerritPatches) run.gerritPatches = run.gerritPatches.filter(patch => keep(patch.id));
    if (run.subjects) run.subjects = run.subjects.filter(subject => keep(subject.sha));
    if (Array.isArray(run.localCommits)) run.localCommits = run.localCommits.filter(keep);
    for (const key of drop) { delete run.landsOn?.[key]; delete run.progress?.items?.[key]; delete run.usage?.byCommit?.[key]; }
    await removeArtifacts(path.join(directory, 'artifacts'), patterns);
    await this.persist(run);
    return true;
  }

  async finding(id, resultIndex, commentIndex) {
    const run = this.get(id);
    const result = run.results[resultIndex];
    const comment = result?.comments[commentIndex];
    if (!comment) throw new Error('Unknown finding.');
    if (!result.sha) throw new Error('The reviewed revision is unavailable.');
    return { ...comment, sha: result.sha,
      content: await readFileAtCommit(run.repo, result.sha, comment.file) };
  }

  async reportFiles(id, commit) {
    const run = this.get(id);
    if (commit !== undefined && !run.commits.includes(commit)) throw new Error('Unknown review commit.');
    const directory = path.join(this.storage, id, 'artifacts');
    let summary;
    try { summary = await artifact(directory, 'summary.json'); }
    catch (error) {
      if (!run.results?.some(r => r.markdown)) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
      summary = {};
    }
    const files = [];
    if (!run.signature && !ACTIVE.has(run.status)) {
      this.runs.get(id).signature = run.signature = this.signature(run);
      await this.persist(this.runs.get(id));
    }
    for (const sha of run.commits) {
      if (commit && commit !== sha) continue;
      const entry = summaryEntry(summary, sha, run.gerritPatches);
      const result = run.results?.find(r => resultKey(r) === sha);
      for (const relative of [entry?.markdown, result?.markdown]) {
        if (typeof relative !== 'string' || !relative.endsWith('.md')) continue;
        const file = await artifactPath(directory, relative).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (!file) continue;
        if ((await fs.stat(file)).isFile()) {
          await fs.access(file, fs.constants.R_OK);
          const signature = signatureOf(run, result);
          if (signature && !ACTIVE.has(run.status)) {
            const original = await fs.readFile(file, 'utf8');
            const signed = signedReport(original, signature, [run, result].flatMap(owner => [owner?.signature, owner?.fullSignature]).filter(Boolean));
            if (signed !== original) await fs.writeFile(file, signed);
          }
          files.push(file);
          break;
        }
      }
    }
    return [...new Set(files)];
  }

  async dispose() {
    this.disposed = true;
    const { preparing } = this;
    preparing?.stop.abort(new Error(SHUTDOWN));
    const active = [...this.children.entries()];
    // Repositories may already have been removed from VS Code at shutdown.
    for (const [id, process] of active) {
      const run = this.runs.get(id);
      if (!process.finishing && ACTIVE.has(run.status)) {
        run.status = 'cancelling';
        process.checks.abort();
        process.child?.kill('SIGINT');
      }
    }
    await preparing?.done.catch(() => {});
    await Promise.all(active.map(([, p]) => p.done));
    await this.pendingWrites;
  }
}

module.exports = { ReviewService, reviewArguments, collectResults, readFindings, artifact, artifactPath };
