'use strict';

const vscode = require('vscode');
const fs = require('node:fs/promises');
const path = require('node:path');
const { ReviewService } = require('./service');
const { executable, extensionCodexPaths, listModels, readLimits: readCodexLimits } = require('./codex');
const { extensionClaudePaths, listModels: listClaudeModels, readLimits: readClaudeLimits } = require('./claude');
const { AccountLimits } = require('./limits');
const { AGENTS, AgentConnections } = require('./auth');
const { ClaudeAccounts } = require('./claude-accounts');
const { listModels: listAuggieModels } = require('./auggie');
const { repositoryRoot, currentBranch, git, mergedCommits, landedCommits, holdingBranches } = require('./git');
const { startBridge } = require('./bridge');
const { reviewHtml } = require('./view');
const { finished, title: reviewTitle, summarize, findings: findingCounts, reports: patchReports } = require('./history');
const { resultKey } = require('./review-targets');
const { lreviewStatus: readLreviewStatus, toolVersion, gitStatus: readGitStatus, GIT_URL, LREVIEW_URL } = require('./prerequisites');
const { versionProblem, ToolVersions } = require('./tool-versions');
const { ReviewDiff, SCHEME: DIFF_SCHEME } = require('./review-diff');
const { readComments, readThread, forPatchset } = require('./gerrit-comments');
const { readConflicts } = require('./gerrit-conflicts');
const { findReviews, reviewDetails, commitInfo } = require('./review-lookup');
const { connectMcp, checkMcp } = require('./mcp-setup');
const { GlobalStatistics } = require('./global-statistics');
const { PublicationRegistry, UNCONFIRMED } = require('./publication-registry');
const { GERRIT_URL, findGerrit, configFile: gerritConfigFile, probe: probeGerrit, GerritConnection, botName } = require('./gerrit');
const { GerritPatches } = require('./gerrit-patches');
const { draftsOnly, gerritEnvironment, removeWorkFolder } = require('./gerrit-cli');
const { repositoryProject } = require('./gerrit-project');
const { GerritQueue, filters: queueFilterState, chosenAuthors, FILTERS: QUEUE_FILTERS, DEFAULT_FILTERS: QUEUE_DEFAULTS, readDiscussion, aiReviews, latestState, AUTO_REFRESH } = require('./gerrit-queue');
const { needsBuild, waitsForBuild, pendingBuild, sendBuilds } = require('./gerrit-build');
const { GerritLinks, readChange, changeDetails, readPatchsetFiles, searchChanges } = require('./gerrit-links');
const { cleanupPlan } = require('./history-cleanup');
const { reviewSignature, signatures } = require('./signature');
const { GerritPublication } = require('./publication');
const { migrateStorage } = require('./migrate');
const l10n = require('./l10n');
const { t, tn } = l10n;
const DASHBOARD_URL = 'https://github.com/lustre-tools/llm_code_and_review_tools/tree/main/gerrit_dashboard';
const GERRIT_ORIGIN = 'https://review.whamcloud.com';
const PATCHES_TABS = ['url', 'waiting', 'progress'];
const LAYOUTS = ['list', 'cards', 'groups'];

let shutdown;

async function activate(context) {
  if (!vscode.workspace.isTrusted) return;
  const config = () => vscode.workspace.getConfiguration('lustreReview');
  // Keep an existing workspace override; otherwise save a choice made in the panel for all projects.
  const saveSetting = (key, value) => config().update(key, value, config().inspect(key)?.workspaceValue !== undefined ?
    vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
  // How many lens reviewers lreview starts: auto (one to five, by the change), one or all.
  const LENS_PLANS = ['auto', 'one', 'all'];
  const lensPlan = () => LENS_PLANS.includes(config().get('lensPlan')) ? config().get('lensPlan') : 'auto';
  // The language of Lustre Review: chosen in AI Settings, or VS Code's when
  // it is one of ours, else English.
  const LANGUAGE_IDS = l10n.LANGUAGES.map(language => language.id);
  const languageSetting = () => LANGUAGE_IDS.includes(config().get('language')) ? config().get('language') : 'auto';
  let translation = l10n.use(l10n.resolveLanguage(languageSetting(), vscode.env.language));
  const languageInfo = () => ({ setting: languageSetting(), vscode: l10n.resolveLanguage('auto', vscode.env.language), active: translation.language });
  if (process.platform === 'win32') {
    vscode.window.showErrorMessage(t('Lustre Review Helper requires Linux, macOS, or a VS Code Remote WSL/SSH workspace (lreview uses POSIX worktrees and process groups).'));
    return;
  }
  const output = vscode.window.createOutputChannel('Lustre Review Helper');
  context.subscriptions.push(output);
  const storage = (context.storageUri || context.globalStorageUri).fsPath;
  // Published under a new identifier: its folders start with the old one's data.
  const migrated = await migrateStorage({ id: context.extension?.id, folders: [context.globalStorageUri?.fsPath, context.storageUri?.fsPath] })
    .catch(error => { output.appendLine(`Storage of the earlier identifier: ${error.message}`); return []; });
  for (const folder of migrated) output.appendLine(`Copied the reviews and statistics of the earlier identifier into ${folder}.`);
  const findCodex = () => executable('codex', config().get('codexPath'),
    extensionCodexPaths(vscode.extensions.getExtension('openai.chatgpt')?.extensionPath));
  const findClaude = () => executable('claude', config().get('claudePath'),
    extensionClaudePaths(vscode.extensions.getExtension('Anthropic.claude-code')?.extensionPath));
  const findLreview = () => executable('lreview', config().get('lreviewPath'));
  const findAuggie = () => executable('auggie', config().get('auggiePath'));
  // Every use of the tools goes through the checked ones; only the cards in AI
  // Settings look at whatever is installed.
  const toolVersions = new ToolVersions();
  const locateGerritCli = async () => findGerrit(config().get('gerritPath'), await findLreview().catch(() => undefined));
  const findGerritCli = async () => toolVersions.usable('gerrit-cli', await locateGerritCli());
  // gerrit-dashboard installs beside lreview and gerrit-cli.
  const locateDashboard = async () => {
    const candidates = [];
    for (const tool of [await findLreview().catch(() => undefined), await locateGerritCli().catch(() => undefined)].filter(Boolean)) {
      for (const location of [tool, await fs.realpath(tool).catch(() => tool)]) candidates.push(path.join(path.dirname(location), 'gerrit-dashboard'));
    }
    try { return await executable('gerrit-dashboard', config().get('gerritDashboardPath'), [...new Set(candidates)]); }
    catch { throw new Error(t('gerrit-dashboard was not found. Install it or set Lustre Review: Gerrit Dashboard Path.')); }
  };
  const findDashboard = async () => toolVersions.usable('gerrit-dashboard', await locateDashboard());
  // Claude Code writes the conflicts report, so a signed-out one writes none.
  const connectedClaude = async account => {
    await (account ? claudeAccounts.check(account) : connections.refresh('claude'));
    return claudeStatus(account) === 'connected' ? findClaude().catch(() => undefined) : undefined;
  };
  const agentLabel = value => ({ codex: 'Codex', claude: 'Claude Code', auggie: 'Augment' })[value] || value;
  const service = new ReviewService({ storage: path.join(storage, 'runs'),
    signature: (run, full = config().get('gerritSignatureDetails', false)) => reviewSignature(config().get('gerritBotName', ''), run, full),
    account: agent => agent === 'claude' ? claudeAccountId : undefined,
    discoverModels: async (agent, account) => {
      try {
        return agent === 'auggie' ? await listAuggieModels(await findAuggie()) :
          agent === 'claude' ? await listClaudeModels(await findClaude(), account ? { env: claudeAccounts.environment(account) } : {}) : await listModels(await findCodex());
      } catch (error) {
        // Not in the message, which MCP clients read too.
        if (error.details) output.appendLine(`${agentLabel(agent)}: ${error.details}`);
        throw error;
      }
    },
    findConflicts: async (patch, repo, options) => (await readConflicts(await findGerritCli(), patch, repo, options)).summary,
    settings: async agent => {
      const lreview = await findLreview();
      // MCP clients start reviews without the checks of the Review tab.
      await checkLreview(lreviewStatus.status !== 'installed');
      if (versionProblem('lreview', lreviewStatus)) throw new Error(versionProblem('lreview', lreviewStatus));
      const conflictReport = config().get('conflictReport', false) === true;
      // Read once: the whole review runs under the account chosen at its start.
      const account = claudeAccountId;
      if (account && agent === 'claude' && await claudeAccounts.check(account) !== 'connected') throw new Error(accountProblem(account));
      const claude = conflictReport ? await connectedClaude(account) : undefined;
      return { lreview, lreviewVersion: lreviewStatus.version, conflictReport, lensPlan: lensPlan(),
        ...(account && (agent === 'claude' || claude) ? { account: { id: account, name: claudeAccounts.get(account).name, base: claudeAccounts.environment(account), environment: claudeAccounts.launcherEnvironment(account) } } : {}),
        ...(conflictReport ? { claude, gerrit: await findGerritCli().catch(() => undefined) } : {}),
        [agent]: await (agent === 'auggie' ? findAuggie() : agent === 'claude' ? findClaude() : findCodex()), promptsDir: config().get('promptsDir'),
        jobs: config().get('jobs'), timeout: config().get('timeout'), mode: config().get('mode') };
    } });
  await service.initialize();
  if (service.tooLarge.length) {
    const files = service.tooLarge.join(', '), told = context.workspaceState.get('tooLargeRuns', []);
    output.appendLine(`Saved reviews that are too large to open: ${files}`);
    if (service.tooLarge.some(file => !told.includes(file))) {
      await context.workspaceState.update('tooLargeRuns', service.tooLarge);
      void vscode.window.showWarningMessage(t('Some saved reviews are too large to open, so Reports & History does not show them: {files}. Their reports are in the artifacts folder beside each file.', { files }));
    }
  }
  await context.workspaceState.update('gerritPatches', undefined);
  const statistics = new GlobalStatistics({ file: path.join(context.globalStorageUri.fsPath, 'usage-statistics.json'),
    workspaceStorage: context.storageUri ? path.dirname(path.dirname(storage)) : undefined, extensionId: path.basename(storage) });
  await statistics.initialize({ legacy: context.workspaceState.get('usageStatistics'), runs: service.runs.values() });
  // Reviews published from any window, keyed by Gerrit project rather than folder.
  const registry = new PublicationRegistry({ file: path.join(context.globalStorageUri.fsPath, 'publications.json'),
    workspaceStorage: context.storageUri ? path.dirname(path.dirname(storage)) : undefined, extensionId: path.basename(storage) });
  await registry.initialize([...service.runs.values()]).catch(error => output.appendLine(`Published reviews: ${error.message}`));
  let statisticsTimer;
  const saveStatistics = () => {
    clearTimeout(statisticsTimer); statisticsTimer = undefined;
    return statistics.sync();
  };
  // Existing reports predate notification tracking; do not turn the entire archive NEW.
  const readReports = new Set(context.workspaceState.get('readReports', [...service.runs.values()].filter(finished).map(run => run.id)));
  await context.workspaceState.update('readReports', [...readReports]);
  const hiddenHistory = new Set(context.workspaceState.get('hiddenHistory', []));
  let autoOpenReports = context.workspaceState.get('autoOpenReports', true) !== false;
  // Publishing reaches other people: only an explicit choice turns it on.
  let autoPublish = context.workspaceState.get('autoPublish', false) === true;
  let publishGeneration = 0;
  const reportAvailability = new Map();
  const indexingReports = new Map();
  const openingReports = new Set();
  let currentReview = context.workspaceState.get('currentReview');
  let lreviewStatus = { status: 'checking', installed: false };
  let lreviewCheckedAt = 0, lreviewPending;
  async function checkLreview(force = false) {
    if (disposed) return;
    if (lreviewPending) { await lreviewPending; if (!force) return; }
    if (!force && Date.now() - lreviewCheckedAt < 30000) return;
    lreviewPending = (async () => {
      try {
        const binary = await findLreview();
        if (!(await fs.stat(binary)).isFile()) throw new Error('Not an executable file.');
        lreviewStatus = await readLreviewStatus(binary, { version: file => toolVersions.read(file, true) });
      } catch { lreviewStatus = { status: 'missing', installed: false }; }
      lreviewCheckedAt = Date.now(); update();
    })();
    try { await lreviewPending; } finally { lreviewPending = undefined; }
  }
  let gitState = { status: 'checking', installed: false };
  let gitCheckedAt = 0, gitPending;
  async function checkGit(force = false) {
    if (disposed) return;
    if (gitPending) { await gitPending; if (!force) return; }
    if (!force && Date.now() - gitCheckedAt < 30000) return;
    gitPending = readGitStatus().then(status => { gitState = status; gitCheckedAt = Date.now(); update(); });
    try { await gitPending; } finally { gitPending = undefined; }
  }

  let dashboardStatus = { status: 'checking', installed: false };
  let dashboardCheckedAt = 0, dashboardPending;
  async function checkDashboard(force = false) {
    if (disposed) return;
    if (dashboardPending) { await dashboardPending; if (!force) return; }
    if (!force && Date.now() - dashboardCheckedAt < 30000) return;
    dashboardPending = locateDashboard().then(async binary => ({ ...toolVersion(await toolVersions.read(binary, true)), path: binary }))
      .catch(() => ({ status: 'missing', installed: false }))
      .then(status => { dashboardStatus = status; dashboardCheckedAt = Date.now(); update(); });
    try { await dashboardPending; } finally { dashboardPending = undefined; }
  }

  let selectedRepository;
  // The Gerrit project of the selected repository, for Waiting Review and In progress.
  let projectInfo;
  let branch = '';
  let commits = [];
  let selected = new Set();
  // Commits already on the branch this work is based on are hidden by default.
  let hideMerged = context.workspaceState.get('hideMerged', true) !== false;
  let mergedBase;
  let merged = new Set();
  const shown = () => hideMerged && mergedBase ? commits.filter(c => !merged.has(c.sha)) : commits;
  let agent = ['claude', 'auggie'].includes(context.workspaceState.get('agent')) ? context.workspaceState.get('agent') : 'codex';
  // The Claude Code account for reviews; undefined is the main sign-in. Kept
  // per workspace like the agent, and never changed except by the user: a
  // signed-out or removed account blocks reviews instead of being replaced.
  let claudeAccountId = context.workspaceState.get('claudeAccount') || undefined;
  // Each account remembers its own model: plans offer different ones.
  const choiceKey = kind => `${kind}:${agent}${agent === 'claude' && claudeAccountId ? `:${claudeAccountId}` : ''}`;
  const savedModel = () => context.workspaceState.get(choiceKey('model'), agent === 'codex' ? context.workspaceState.get('model') : undefined);
  const savedEffort = () => context.workspaceState.get(choiceKey('effort'), agent === 'codex' ? context.workspaceState.get('effort', '') : '');
  let model = savedModel();
  let effort = savedEffort();
  let modelSequence = 0;
  let loadingModels = false;
  let mode = context.workspaceState.get('mode', config().get('mode'));
  let lenses = context.workspaceState.get('lenses', true) !== false;
  const useLenses = () => mode === 'full' && lenses;
  let notice = '';
  let selectedRun;
  let selectedGerritRun;
  let conflictScan, conflictRequest;
  context.subscriptions.push({ dispose: () => conflictRequest?.abort() });
  // Reports & History opens on Local after a restart, with no review chosen.
  let historyTab = 'local';
  const SETTINGS_TABS = ['accounts', 'agent', 'utilities', 'mcp', 'other', 'language'];
  let settingsTab = SETTINGS_TABS.includes(context.workspaceState.get('settingsTab')) ? context.workspaceState.get('settingsTab') : 'accounts';
  // The diff button keeps the last scope chosen from its menu, like GitHub's merge button.
  let diffScope = context.workspaceState.get('diffScope') === 'all' ? 'all' : 'commented';
  const showReview = review => {
    if (review.gerritPatches?.length) { selectedGerritRun = review.id; historyTab = 'gerrit'; }
    if (!review.gerritPatches?.length || review.localCommits?.length) { selectedRun = review.id; if (!review.gerritPatches?.length) historyTab = 'local'; }
  };
  let starting = false;
  let view;
  const sections = ['settings', 'commits', 'gerritPatches', 'review', 'history'];
  let section = context.workspaceState.get('section', 'commits');
  if (!sections.includes(section)) section = 'review';
  let logRun;
  let refreshSequence = 0;
  let disposed = false;
  let timer;
  let limitsTimer;
  let draftKey;
  let statsCleared = context.workspaceState.get('statsCleared', false);
  // Reports & History clean-up: Gerrit status of reviewed changes, when open
  // changes were last read, and the landed commits of each repository.
  const changeStatus = new Map(), changeInfoAt = new Map(), localChecks = new Map();
  let sweepChain = Promise.resolve(), historyCheck, nextGerritCheck = 0, gerritCheckFailed = false;
  let latestActiveId;
  let reviewError = false;
  const connectionStates = new Map();
  const authActions = new Set();
  const mcpActions = new Set();
  const mcpMessages = new Map();
  const mcpChecks = new Map();
  const mcpKey = (target, repository = selectedRepository) => `${target}:${target === 'codex' ? '' : repository?.id}`;
  const loginTerminals = new Map();
  // Sign-ins of further Claude Code accounts, by account.
  const accountTerminals = new Map();
  const accountActions = new Set();
  const finders = { codex: findCodex, claude: findClaude, auggie: findAuggie };
  const gerritCwd = () => selectedRepository?.path || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || require('node:os').homedir();
  const gerrit = new GerritConnection(locateGerritCli, () => update(), { version: binary => toolVersions.read(binary, true) });
  const gerritPatches = new GerritPatches({ find: findGerritCli,
    cwd: () => selectedRepository?.path, changed: () => update(), outdated: () => refreshQueue() });
  const gerritReady = repo => findGerritCli().then(binary => probeGerrit(binary, repo), error => ({ status: 'missing', message: error.code === 'version' ? error.message : t('Install gerrit-cli in AI Settings.') }));
  const publication = new GerritPublication({ service, find: async () => toolVersions.usable('lreview', await findLreview()), registry, check: repo => gerritReady(repo), changed: () => update() });
  // Runs whose finished patches are being published automatically.
  const publishingRuns = new Set();
  const sendingReports = new Map();
  const isPublishing = id => publishingRuns.has(id) || [...sendingReports.values()].includes(id) || publication.busy(id);
  // Changes where the Gerrit account is a reviewer; the last refresh of each
  // project is shared by all windows.
  const queue = new GerritQueue({ file: path.join(context.globalStorageUri.fsPath, 'gerrit-reviews.json'),
    dataDir: path.join(context.globalStorageUri.fsPath, 'gerrit-dashboard'), findDashboard, findGerrit: findGerritCli, changed: () => queueChanged() });
  // A review being prepared or running keeps what it was started with.
  const queueChanged = () => { if (!starting && !activeRun()) gerritPatches.follow(queueItems()); update(); };
  await queue.load().catch(error => output.appendLine(`Gerrit reviews: ${error.message}`));
  // The Gerrit change of each local commit, for the link icon in Local commits.
  const links = new GerritLinks({ file: path.join(context.globalStorageUri.fsPath, 'gerrit-links.json'), findGerrit: findGerritCli, changed: () => update() });
  await links.load().catch(error => output.appendLine(`Gerrit links: ${error.message}`));
  // The branches a commit can be meant for tell its change from the changes on
  // other branches with the same Change-Id. A fetch may add some: asked again after ten minutes.
  const heldBy = new Map();
  const locate = async (repo, commits) => {
    const todo = commits.map(commit => commit.sha).filter(sha => !(Date.now() - heldBy.get(`${repo}\n${sha}`)?.at < 600000));
    if (!todo.length) return;
    const found = await holdingBranches(repo, todo).catch(() => new Map());
    for (const sha of todo) heldBy.set(`${repo}\n${sha}`, { at: Date.now(), branches: found.get(sha) });
  };
  const located = (repo, commit) => ({ ...commit, branches: heldBy.get(`${repo}\n${commit.sha}`)?.branches });
  const linkOf = commit => links.view(projectInfo?.project, located(selectedRepository?.path, commit));
  const checkCommits = async (project, repo, commits) => {
    await locate(repo, commits);
    if (!disposed) await links.check(project, commits.map(commit => located(repo, commit)), repo);
  };
  const checkLinks = () => {
    if (!projectInfo?.project || !selectedRepository) return;
    void checkCommits(projectInfo.project, selectedRepository.path, shown()).catch(error => output.appendLine(`Gerrit links: ${error.message}`));
  };
  let patchesTab = PATCHES_TABS.includes(context.workspaceState.get('patchesTab')) ? context.workspaceState.get('patchesTab') : 'url';
  let queueFilters = queueFilterState(context.workspaceState.get('queueFilters'));
  // By project: another one has other authors.
  let queueAuthors = context.workspaceState.get('queueAuthors') || {};
  const patchesLayout = () => LAYOUTS.includes(config().get('gerritPatchesLayout')) ? config().get('gerritPatchesLayout') : 'groups';
  const queueItems = () => { const data = queue.get(projectInfo?.project); return [...data.waiting, ...data.progress]; };
  // This extension's AI review of a change's current patchset: published, or
  // ready and not published, in this window or another.
  const queueMarks = (project, item) => {
    // One AI review per patchset: a published one turns the checkbox off.
    const posted = registry.find(project, item.number, item.ps);
    const ready = posted ? [] : registry.ready(project, item.number, item.ps).filter(entry => !hiddenHistory.has(entry.run));
    const here = ready.find(entry => service.runs.has(entry.run));
    return { ...(posted ? { published: { postedAt: posted.postedAt } } : {}),
      ...(ready.length ? { aiReady: here ? { here: true } : { here: false, folder: ready[0].folder } } : {}) };
  };
  const queueView = () => {
    const project = projectInfo?.project, data = queue.get(project), patches = gerritPatches.get();
    const chosen = new Map(patches.items.map(item => [item.number, item.patchset])), adding = new Set(patches.adding);
    const decorate = item => ({ ...item, selected: chosen.get(item.number) === item.ps, adding: adding.has(item.number),
      buildAsked: waitsForBuild(item) ? item.buildAsked : undefined, buildPending: pendingBuild(item), canBuild: needsBuild(item), ...queueMarks(project, item) });
    return { project, projectError: projectInfo?.error, installed: dashboardStatus.status, refreshing: data.refreshing, sendingBuild: !!project && sendingBuild === project, error: data.error, errorCode: data.errorCode,
      loaded: data.loaded, refreshedAt: data.refreshedAt, account: data.account, waiting: data.waiting.map(decorate), progress: data.progress.map(decorate) };
  };
  // BUILD for the changes ticked in a list, from its Actions menu: those the
  // list says need one, as long as Gerrit still says so.
  let sendingBuild, buildTask;
  async function sendBuild({ project, tab, changes }) {
    const asked = new Set((Array.isArray(changes) ? changes : []).map(change => `${change?.number}/${change?.ps}`));
    const ticked = new Set(gerritPatches.get().items.map(patch => `${patch.number}/${patch.patchset}`));
    const chosen = project && project === projectInfo?.project && ['waiting', 'progress'].includes(tab) ?
      queue.get(project)[tab].filter(item => [asked, ticked].every(set => set.has(`${item.number}/${item.ps}`)) && needsBuild(item)) : [];
    if (sendingBuild || !chosen.length) { update(); return; }
    sendingBuild = project; update();
    try {
      buildTask = sendBuilds({ queue, project, cwd: selectedRepository.path, changes: chosen.map(({ number, ps }) => ({ number, ps })),
        lock: path.join(context.globalStorageUri.fsPath, 'gerrit-build'), find: findGerritCli, check: gerritReady, log: line => output.appendLine(line) });
      const results = await buildTask;
      const list = (result, words = ({ number }) => `#${number}`) => results.filter(entry => entry.result === result).map(words).join(', ');
      const sent = list('sent'), left = list('left', ({ number, reason }) => `#${number} (${reason})`), failed = list('failed'), unknown = list('unknown');
      const text = [sent && t('BUILD sent to {list}.', { list: sent }), left && t('Left alone: {list}.', { list: left }),
        failed && t('Not sent to {list}. Check the Gerrit connection and try again.', { list: failed }),
        unknown && t('Gerrit did not answer for {list}, so BUILD may be there already. Check the change in Gerrit before sending it again.', { list: unknown })].filter(Boolean).join(' ');
      output.appendLine(text);
      if (!disposed) void vscode.window[failed || unknown ? 'showWarningMessage' : 'showInformationMessage'](text);
    } finally { buildTask = undefined; sendingBuild = undefined; update(); }
  }
  // Other people's AI reviews of the patchset a Gerrit report reviewed, shown
  // under Publish. Read when the report is shown, at most once a minute.
  const otherAi = new Map();
  // Both checks hand back a read in progress, so an agent can wait for it.
  async function checkOtherAi(patch) {
    const saved = otherAi.get(patch.number);
    if (saved?.pending) return saved.pending;
    if (saved && Date.now() - saved.at < 60000) return;
    const pending = (async () => {
      let entry;
      try { entry = { at: Date.now(), reviews: aiReviews(await readDiscussion(await findGerritCli(), patch.number, gerritCwd())) }; }
      catch (error) { entry = { at: Date.now() }; output.appendLine(`Gerrit comments for #${patch.number}: ${error.message}`); }
      if (disposed) return;
      otherAi.set(patch.number, entry);
      update();
    })();
    otherAi.set(patch.number, { ...saved, pending });
    return pending;
  }
  const signatureText = value => String(value || '').replace(/^\[|\]$/g, '').trim();
  const otherAiReviews = patch => {
    const reviews = otherAi.get(patch.number)?.reviews;
    if (!reviews) return undefined;
    // Leave out this extension's own publication; flag my account's others.
    const me = queue.get(patch.project).account, ours = registry.find(patch.project, patch.number, patch.patchset);
    return reviews.filter(review => review.patchset === patch.patchset)
      .filter(review => !(ours && (me ? review.author === me : review.signature === signatureText(ours.signature))))
      .map(({ author, signature, count, at }) => ({ author, signature, count, at, ...(me && author === me ? { mine: true } : {}) }));
  };
  // Reports & History: the Gerrit state of the change a report is about.
  // Read when the report is shown, at most once a minute: `gerrit info` for
  // the current patchset, CI and votes, and, once per pair of patchsets,
  // `gerrit diff` for the files a newer patchset changed.
  const changeInfo = new Map(), patchsetFiles = new Map(), localChangeIds = new Map(), localDates = new Map(), reportChecks = new Map();
  // The Change-Id of a reviewed local commit and when it was made.
  const identify = async (repo, sha) => {
    if (localChangeIds.has(sha)) return;
    const { changeId, committedAt } = await commitInfo(repo, sha);
    localDates.set(sha, committedAt); localChangeIds.set(sha, changeId || null);
  };
  // An answer that comes late never replaces a newer one. at: when it was asked.
  const noteChange = (number, details, at) => {
    const known = changeInfo.get(number);
    if (known && (known.ps > details.ps || (known.ps === details.ps && known.at > at))) return;
    changeInfo.set(number, { ...details, at }); changeStatus.set(number, details.status);
  };
  async function checkReport(report) {
    const last = reportChecks.get(report.id);
    if (last?.pending) return last.pending;
    if (last && Date.now() - last.at < 60000) return;
    const pending = readReport(report);
    reportChecks.set(report.id, { pending });
    return pending;
  }
  async function readReport(report) {
    try {
      const run = service.runs.get(report.runId), cwd = run?.repo || gerritCwd();
      const binary = await findGerritCli();
      let number = report.gerritPatch?.number;
      const reviewed = report.gerritPatch?.patchset;
      if (!report.gerritPatch) {
        const sha = report.reportSha;
        await identify(cwd, sha);
        const changeId = localChangeIds.get(sha);
        if (changeId && projectInfo?.project) {
          await checkCommits(projectInfo.project, cwd, [{ sha, changeId }]);
          number = linkOf({ sha, changeId }).number;
        }
      }
      if (number) {
        const at = Date.now(), details = changeDetails(await readChange(binary, `${GERRIT_ORIGIN}/${number}`, cwd), number);
        if (details) noteChange(number, details, at);
        const key = `${number}:${reviewed}:${details?.ps}`;
        if (reviewed && details?.ps > reviewed && !patchsetFiles.has(key)) patchsetFiles.set(key, await readPatchsetFiles(binary, number, reviewed, details.ps, cwd));
      }
    } catch (error) { output.appendLine(`Gerrit details for a report: ${error.message}`); }
    finally { reportChecks.set(report.id, { at: Date.now() }); if (!disposed) update(); }
  }
  const reportGerrit = report => {
    const account = projectInfo?.project ? queue.get(projectInfo.project).account : undefined;
    const mark = votes => (votes || []).map(vote => ({ ...vote, ...(account && vote.name === account ? { me: true } : {}) }));
    const ci = (item, details) => latestState(item, queue.get(projectInfo?.project).readAt, details && { ...details, votes: mark(details.votes) });
    if (report.gerritPatch) {
      const patch = report.gerritPatch, details = changeInfo.get(patch.number);
      const item = projectInfo?.project === patch.project ? queueItems().find(entry => entry.number === patch.number) : undefined;
      const current = Math.max(details?.ps || 0, item?.ps || 0) || undefined;
      const changed = current > patch.patchset ? patchsetFiles.get(`${patch.number}:${patch.patchset}:${current}`) : undefined;
      return { kind: 'gerrit', number: patch.number, reviewed: patch.patchset, ...(current ? { current } : {}), ...(details ? { status: details.status } : {}),
        ...(details?.status === 'NEW' && details.mergeable === false ? { conflict: true } : {}),
        ...ci(item, details), ...(changed ? { changed } : {}), loading: !details && !item };
    }
    const sha = report.reportSha, changeId = localChangeIds.get(sha);
    if (changeId === undefined) return { kind: 'local', sha, link: { state: 'checking' } };
    const link = linkOf({ sha, changeId });
    const details = link.number ? changeInfo.get(link.number) : undefined;
    return { kind: 'local', sha, link, ...(details ? { current: details.ps, status: details.status, ...ci(undefined, details) } : {}) };
  };
  function refreshQueue(manual = false) {
    if (!projectInfo?.project) {
      if (manual) throw new Error(projectInfo?.error || t('Choose a Git repository with a Gerrit remote in Local commits.'));
      return;
    }
    void queue.refresh(projectInfo.project, selectedRepository.path);
  }
  // The first look at a project loads it; later refreshes are by hand. Conflicts
  // that were not asked for yet, as after an update of the extension, are now.
  const loadQueue = () => {
    if (section !== 'gerritPatches' || patchesTab === 'url' || !projectInfo?.project) return;
    const data = queue.get(projectInfo.project);
    if (!data.loaded && !data.refreshing && !data.error) refreshQueue();
    else if (data.loaded && !data.refreshing) void queue.checkConflicts(projectInfo.project, selectedRepository.path);
  };
  const reviewDiff = new ReviewDiff(vscode);
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, reviewDiff), { dispose: () => reviewDiff.dispose() });
  // The Comments panel follows the review chosen on the open Reports & History tab.
  let commentsIdentity = '', commentsSequence = 0;
  async function openGerritConfig() {
    const file = await gerritConfigFile(gerritCwd());
    // A click creates only a missing CLI-owned file; never overwrite credentials.
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    let handle;
    try {
      handle = await fs.open(file, 'wx', 0o600);
      await handle.writeFile('# Gerrit CLI configuration. Existing environment variables take precedence.\n# Create an HTTP password in Gerrit: Settings > HTTP Credentials.\nGERRIT_URL=https://review.whamcloud.com\nGERRIT_USER=\nGERRIT_PASS=\n');
    } catch (e) { if (e.code !== 'EEXIST') throw new Error(t('Could not create the Gerrit CLI configuration file. Check its directory permissions.')); }
    finally { await handle?.close(); }
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    await vscode.window.showTextDocument(document, { preview: false });
  }
  const connections = new AgentConnections(finders, () => {
    if (disposed) return;
    for (const entry of connections.all()) {
      const previous = connectionStates.get(entry.agent);
      if (previous !== undefined && previous !== entry.status) {
        service.modelCache.delete(entry.agent); accountLimits.invalidate();
      }
      connectionStates.set(entry.agent, entry.status);
    }
    // Wait for the saved agent's check before selecting an available alternative.
    if (!activeRun() && !starting && !['connected', 'checking'].includes(agentStatus(agent)) && !(agent === 'claude' && (claudeAccountId || otherClaude()))) {
      const next = connections.all().find(entry => entry.status === 'connected');
      if (next) {
        ++modelSequence; loadingModels = false;
        agent = next.agent; model = savedModel(); effort = savedEffort();
        void context.workspaceState.update('agent', agent);
      }
    }
    update(); refreshLimits();
  });
  const claudeAccounts = new ClaudeAccounts({ root: path.join(context.globalStorageUri.fsPath, 'accounts', 'claude'),
    find: findClaude, readLimits: readClaudeLimits, changed: () => { update(); if (!disposed) refreshLimits(); },
    signedOut: id => service.modelCache.delete(`claude:${id}`) });
  const refreshAccounts = force => claudeAccounts.refreshAll(force, !!accountsShown()).catch(error => output.appendLine(`Claude Code accounts: ${error.message}`));
  const claudeStatus = account => account ? claudeAccounts.get(account).status : connections.get('claude').status;
  const agentStatus = value => value === 'claude' ? claudeStatus(claudeAccountId) : connections.get(value).status;
  // An account beside the main one that is signed in, or may still turn out to be.
  const otherClaude = () => claudeAccounts.all().some(entry => ['connected', 'checking'].includes(entry.status));
  const accountProblem = account => {
    const { name, status } = claudeAccounts.get(account);
    return status === 'removed' ? t('Choose a Claude Code account under AI Settings → Agent.') :
      t('The Claude Code account {name} is not connected. Sign in to it under Accounts, or choose another one.', { name });
  };
  // A review must keep the account it started with.
  const accountInUse = id => {
    const run = activeRun();
    return run ? [run.account?.id, run.conflictAccount?.id].includes(id) : (starting || service.starting) && claudeAccountId === id;
  };
  // Whose limits Review shows: those of the running review, else of the next one.
  const limitsOf = (value, account) => value === 'claude' && account ? [claudeAccounts.limits, account] : [accountLimits, value];
  const limitsShown = () => { const run = activeRun(); return run ? limitsOf(run.agent, run.account?.id) : limitsOf(agent, claudeAccountId); };
  const accountsShown = () => view && view.visible !== false && section === 'settings' && settingsTab === 'accounts';
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 20);
  statusBar.name = 'Lustre Review Helper'; statusBar.command = 'lustreReview.status';
  context.subscriptions.push(statusBar); statusBar.show();
  const setStatsCleared = value => {
    const released = value && !statsCleared;
    statsCleared = value;
    void context.workspaceState.update('statsCleared', value);
    // Review let go of a finished batch: what failed in it can go now.
    if (released) void sweepHistory();
  };
  const checked = () => shown().filter(c => selected.has(c.sha)).map(c => c.sha);
  // The compact history deliberately omits results. Review needs the reports
  // that are already available while the remaining commits are still running.
  const activeRun = () => [...service.runs.values()].find(r => service.children.has(r.id) || !finished(r));
  // A running batch cannot take more targets, and finishing it clears both lists.
  const editable = () => {
    if (starting || activeRun()) throw new Error(t('Wait for the current review to finish before changing what to review.'));
  };
  const draft = () => JSON.stringify([selectedRepository?.id, checked(), gerritPatches.get().items.map(p => [p.number,p.patchset]), agent, claudeAccountId, model?.id, effort, mode]);
  const accountLimits = new AccountLimits({
    codex: async options => readCodexLimits(await findCodex(), options),
    claude: async options => readClaudeLimits(await findClaude(), options),
  }, () => update());
  // History already carries usage. get() requires an open repository, and Git
  // discovery has not run yet; old history can also belong to a closed repo.
  await claudeAccounts.load().catch(error => output.appendLine(`Claude Code accounts: ${error.message}`));
  const seedLimits = run => { const [limits, key] = limitsOf(run.agent, run.account?.id); limits.seed(key, run.usage?.limits); };
  for (const run of service.history()) seedLimits(run);
  // Review shows one account. The Accounts tab shows every main sign-in here;
  // the added accounts read theirs together with their status.
  const refreshLimits = () => {
    if (disposed) return;
    if (accountsShown()) for (const entry of connections.all()) if (entry.status === 'connected') void accountLimits.refresh(entry.agent);
    const run = activeRun();
    if (view && view.visible !== false && section === 'review' &&
        (run?.agent === 'claude' ? claudeStatus(run.account?.id) : agentStatus(run?.agent || agent)) === 'connected') {
      const [limits, key] = limitsShown();
      void limits.refresh(key);
    }
  };
  const visibleReports = repository => [...service.runs.values()]
    .filter(run => (!repository || run.repository === repository) && !hiddenHistory.has(run.id) && service.repositories.some(repo => repo.id === run.repository))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt)).flatMap(patchReports);
  const wasRead = report => readReports.has(report.id) || readReports.has(report.runId);
  const hasReport = report => reportAvailability.get(report.id) === true;
  const runWasRead = run => {
    // A failed or unfinished review has no report to read. Reading the others
    // must not hide it: the batch stays until the user leaves Review.
    const reports = patchReports(run), available = reports.filter(hasReport);
    return readReports.has(run.id) || (available.length > 0 && available.every(wasRead) &&
      reports.every(report => report.status === 'completed'));
  };
  const isNew = report => finished(report) && hasReport(report) && !wasRead(report) && !openingReports.has(report.runId);
  const unread = () => visibleReports().filter(isNew);
  async function indexReports(run) {
    if (indexingReports.has(run.id)) return indexingReports.get(run.id);
    const pending = (async () => {
      const reports = patchReports(run);
      const checks = await Promise.allSettled(reports.map(report => service.reportFiles(run.id, report.reportSha)));
      for (const [index, check] of checks.entries()) {
        reportAvailability.set(reports[index].id, check.status === 'fulfilled' && check.value.length > 0);
        if (check.status === 'rejected') output.appendLine(`Cannot read report ${reports[index].id}: ${check.reason.message}`);
      }
      await Promise.all(reports.filter(report => report.gerritPatch).map(report => publication.refresh(run.id, report.reportSha)));
      update();
    })();
    indexingReports.set(run.id, pending);
    try { await pending; } finally { indexingReports.delete(run.id); }
  }
  // One review in the Reports & History list: what its row, its filters and
  // its hover card show, without the review's findings and log.
  const FINDING_KEYS = ['defect', 'minor', 'suggestion', 'typo', 'style', 'nit', 'note', 'other'];
  const knownNumber = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  const historyRow = report => {
    const result = report.results?.[0], counts = findingCounts(report.results || [], 1) || {}, patch = report.gerritPatch;
    const cost = report.usage?.estimatedCostUsd ?? report.usage?.costUsd ?? result?.costUsd;
    const row = { id: report.id, runId: report.runId, startedAt: report.startedAt, status: report.status,
      ...(result ? { result: result.status === 'findings' && counts.total === 0 ? 'clean' : result.status } : {}),
      subject: report.subjects?.[0]?.subject || '', tickets: report.tickets || [], hasReport: hasReport(report), isNew: isNew(report),
      agent: report.agent, ...(report.account ? { account: report.account.name } : {}), model: report.modelName || report.model, effort: report.effort,
      kinds: Object.fromEntries(FINDING_KEYS.filter(key => counts[key] > 0).map(key => [key, counts[key]])),
      ...(knownNumber(result?.duration) ? { duration: result.duration } : {}),
      ...(knownNumber(cost) ? { cost, estimated: knownNumber(report.usage?.estimatedCostUsd), costPartial: !!report.usage?.costPartial } : {}) };
    if (patch) {
      const details = changeInfo.get(patch.number);
      const item = projectInfo?.project === patch.project ? queueItems().find(entry => entry.number === patch.number) : undefined;
      const current = Math.max(details?.ps || 0, item?.ps || 0) || undefined;
      const status = publication.get(report.runId, report.reportSha).status, posted = status === 'posted';
      const elsewhere = !posted && !!registry.find(patch.project, patch.number, patch.patchset);
      return { ...row, gerrit: { change: patch.number, ps: patch.patchset, project: patch.project, ...(patch.branch ? { branch: patch.branch } : {}),
        ...(current ? { current } : {}), published: posted, ...(status === 'drafted' ? { drafted: true } : {}),
        ...(elsewhere ? { publishedElsewhere: true } : {}) } };
    }
    const sha = report.reportSha, changeId = localChangeIds.get(sha) || undefined;
    const view = linkOf({ sha, changeId });
    // For a commit Gerrit has as is: whether an AI review of that patchset is published.
    const published = view.state === 'current' && view.number && view.ps ? !!registry.find(projectInfo.project, view.number, view.ps) : undefined;
    return { ...row, local: { sha, ...(changeId ? { changeId } : {}), ...(branchMembers.shas.has(sha) ? { onBranch: branchMembers.shas.get(sha) } : {}),
      link: { state: view.state, ...(view.number ? { change: view.number } : {}), ...(view.ps ? { ps: view.ps } : {}) },
      ...(published !== undefined ? { published } : {}) } };
  };

  // Reports & History keeps only successful reviews of work still open. A
  // review that failed or was cancelled, and every review of a change that
  // landed or was abandoned, is deleted with its files, not hidden. A batch
  // shown on Review stays until Review lets it go.
  function onReview(run) { return run.id === currentReview && (!finished(run) || (!statsCleared && !runWasRead(run))); }
  // Local reviews on the current branch, for the Current branch filter: the
  // commit is on it, or is an older version of a commit on it (same Change-Id).
  let branchMembers = { head: undefined, shas: new Map() };
  async function updateBranchMembers() {
    if (!selectedRepository) return;
    const repo = selectedRepository, head = commits[0]?.sha;
    if (branchMembers.head !== head || branchMembers.repo !== repo.id) branchMembers = { head, repo: repo.id, shas: new Map() };
    const ids = new Set(commits.map(commit => commit.changeId).filter(Boolean));
    const local = [...new Set([...service.runs.values()].filter(run => run.repository === repo.id)
      .flatMap(run => run.commits.filter(key => /^[a-f0-9]{40,64}$/.test(key))))];
    for (const sha of local) {
      if (branchMembers.shas.has(sha)) continue;
      await identify(repo.path, sha);
      const changeId = localChangeIds.get(sha);
      branchMembers.shas.set(sha, !!head && ((changeId && ids.has(changeId)) || await git(repo.path, ['merge-base', '--is-ancestor', sha, head]).then(() => true, () => false)));
    }
  }
  // The deletion under way: closing the window waits for it to finish.
  let discarding;
  function sweepHistory(abandoned) {
    sweepChain = sweepChain.then(() => sweep(abandoned)).catch(e => output.appendLine(`Reports & History clean-up: ${e.message}`));
    return sweepChain;
  }
  const sweepable = () => [...service.runs.values()].filter(run => finished(run) && !onReview(run) && !isPublishing(run.id) && service.repositories.some(repo => repo.id === run.repository));
  const localCommits = (runs, repo) => [...new Set(runs.filter(run => run.repository === repo.id).flatMap(run => run.commits.filter(key => /^[a-f0-9]{40,64}$/.test(key))))];
  // Asks Gerrit about everything reviewed, beside the clean-up so that Refresh
  // never waits for it. An answer is good for an hour; without one, the next
  // attempt is five minutes later.
  const checkHistory = () => historyCheck ||= readHistory().catch(e => output.appendLine(`Gerrit status of reviewed changes: ${e.message}`))
    .finally(() => { historyCheck = undefined; });
  async function readHistory() {
    const runs = sweepable(), HOUR = 3600000, abandoned = new Set();
    // Patches: one search for the status of every reviewed change, and the
    // current patchset of the open ones, so that outdated reviews show.
    const numbers = [...new Set(runs.flatMap(run => (run.gerritPatches || []).map(patch => patch.number)))];
    if (numbers.length && Date.now() >= nextGerritCheck) {
      nextGerritCheck = Date.now() + HOUR;
      try {
        const binary = await findGerritCli();
        for (let i = 0; i < numbers.length; i += 50) {
          for (const [number, status] of await searchChanges(binary, numbers.slice(i, i + 50), gerritCwd())) {
            if (status !== 'MISSING') changeStatus.set(number, status);
            if (status === 'ABANDONED') abandoned.add(number);
          }
        }
        gerritCheckFailed = false;
        const open = numbers.filter(number => changeStatus.get(number) === 'NEW' && Date.now() - (changeInfoAt.get(number) || 0) >= HOUR).slice(0, 30);
        for (const number of open) {
          if (disposed) return;
          const at = Date.now(), details = changeDetails(await readChange(binary, `${GERRIT_ORIGIN}/${number}`, gerritCwd()).catch(() => undefined), number);
          if (details) { noteChange(number, details, at); changeInfoAt.set(number, Date.now()); }
        }
      } catch (e) {
        nextGerritCheck = Date.now() + 300000;
        // Offline for a day is one line in the log.
        if (!gerritCheckFailed) output.appendLine(`Gerrit status of reviewed changes: ${e.message}`);
        gerritCheckFailed = true;
      }
    }
    // Local commits: most are no longer in the list of Local commits, which
    // checks only those it shows.
    const repo = selectedRepository, project = projectInfo?.project;
    if (!repo || !project || disposed) return abandoned;
    const local = localCommits(runs, repo);
    for (const sha of local) await identify(repo.path, sha);
    await checkCommits(project, repo.path, local.map(sha => ({ sha, changeId: localChangeIds.get(sha) || undefined }))
      .filter(commit => links.stale(project, located(repo.path, commit), HOUR)).slice(0, 30));
    return abandoned;
  }
  async function sweep(abandoned = new Set()) {
    if (disposed) return;
    const runs = sweepable();
    // An older ABANDONED must not survive a missing result, a network
    // failure or a new review. MERGED is final.
    const statuses = new Map([...changeStatus].filter(([number, status]) => status !== 'ABANDONED' || abandoned.has(number)));
    // Local commits: their link to Gerrit, and whether they landed on the base
    // branch. Git is asked at most every ten minutes per repository.
    const drop = new Map();
    for (const repo of service.repositories) {
      const own = runs.filter(run => run.repository === repo.id);
      if (!own.length) continue;
      const linkStates = new Map();
      const local = localCommits(own, repo);
      for (const sha of local) await identify(repo.path, sha);
      // The branch each commit was made for, as its review saved it. Reviews
      // that disagree, or that were made for another project, say nothing.
      const project = repo.id === selectedRepository?.id ? projectInfo?.project : await repositoryProject(repo.path).catch(() => undefined);
      const targets = new Map(), unclear = new Set();
      for (const run of own) for (const [sha, saved] of Object.entries(run.landsOn || {})) {
        if (saved.project && project && saved.project !== project || (targets.get(sha) ?? saved.branch) !== saved.branch) unclear.add(sha);
        targets.set(sha, saved.branch);
      }
      const clear = local.filter(sha => !unclear.has(sha));
      const last = localChecks.get(repo.id);
      if (!last || Date.now() - last.at >= 600000 || clear.some(sha => !last.known.has(sha))) {
        const found = await landedCommits(repo.path, clear.map(sha => ({ sha, changeId: localChangeIds.get(sha) || undefined, target: targets.get(sha) })))
          .catch(() => ({ landed: new Set(), targets: new Map() }));
        localChecks.set(repo.id, { at: Date.now(), known: new Set(clear), ...found });
      }
      const checked = localChecks.get(repo.id);
      // A change that landed or was abandoned counts only on the branch the
      // commit was made for: a backport keeps the Change-Id of a change landed elsewhere.
      if (repo.id === selectedRepository?.id && project) {
        await locate(repo.path, clear.map(sha => ({ sha })));
        for (const sha of clear) {
          const commit = located(repo.path, { sha, changeId: localChangeIds.get(sha) || undefined,
            committedAt: localDates.get(sha), target: checked.targets.get(sha) });
          const closed = links.closed(project, { ...commit, branches: checked.held?.get(sha) || commit.branches });
          if (closed) linkStates.set(sha, closed);
        }
      }
      // Two open repositories can contain the same commit on different branches.
      for (const [id, keys] of cleanupPlan({ runs: own, statuses, links: linkStates, landed: checked.landed })) drop.set(id, keys);
    }
    const removed = [];
    for (const [id, keys] of drop) {
      const run = service.runs.get(id);
      if (disposed) return;
      if (!run || onReview(run) || isPublishing(id)) continue;
      const whole = run.commits.every(key => keys.has(key));
      // Named before the run forgets them.
      const names = new Map([...keys.keys()].map(key => { const patch = run.gerritPatches?.find(item => item.id === key); return [key, patch ? `#${patch.number} PS ${patch.patchset}` : key.slice(0, 7)]; }));
      discarding = service.discard(id, [...keys.keys()]);
      if (!(await discarding)) continue;
      for (const [key, why] of keys) output.appendLine(`Reports & History: deleted the review of ${names.get(key)} (${why}).`);
      if (whole) removed.push(id);
    }
    if (!drop.size) return;
    if (removed.length) {
      await registry.forget(removed).catch(e => output.appendLine(`Published reviews: ${e.message}`));
      for (const id of removed) { hiddenHistory.delete(id); for (const read of [...readReports]) if (read === id || read.startsWith(`${id}:`)) readReports.delete(read); }
      await context.workspaceState.update('hiddenHistory', [...hiddenHistory]);
      await context.workspaceState.update('readReports', [...readReports]);
    }
    const exists = id => visibleReports(selectedRepository?.id).some(report => report.id === id || report.runId === id);
    if (selectedRun && !exists(selectedRun)) selectedRun = undefined;
    if (selectedGerritRun && !exists(selectedGerritRun)) selectedGerritRun = undefined;
    update();
  }

  const state = () => {
    const entries = selectedRepository ? visibleReports(selectedRepository.id) : [];
    const local = entries.filter(r => !r.gerritPatch), online = entries.filter(r => r.gerritPatch);
    const current = selectedRun ? local.find(r => r.id === selectedRun) || local.find(r => r.runId === selectedRun) : undefined;
    const currentGerrit = selectedGerritRun ? online.find(r => r.id === selectedGerritRun) || online.find(r => r.runId === selectedGerritRun) : undefined;
    // The same patchset published by another review, in this window or another.
    const shared = report => {
      const entry = registry.find(report.gerritPatch.project, report.gerritPatch.number, report.gerritPatch.patchset);
      return entry && entry.run !== report.runId ? { postedAt: entry.postedAt, signature: entry.signature } : undefined;
    };
    const forView = source => { const { log, ...run } = source; return { ...run, summary: summarize(run), hasReport: hasReport(run), isNew: isNew(run), gerritState: reportGerrit(run),
      ...(conflictScan?.id === run.id ? { conflictScan } : {}),
      ...(run.gerritPatch ? { publication: publication.get(run.runId, run.reportSha), sharedPublication: shared(run), otherAiReviews: otherAiReviews(run.gerritPatch) } : {}) }; };
    const latest = service.runs.get(currentReview);
    const active = activeRun();
    const review = active || (latest?.repository === selectedRepository?.id ? latest : undefined);
    const logReview = review || (entries[0] && service.runs.get(entries[0].runId));
    const connection = gerrit.get(gerritCwd());
    // What the next review would be signed with, for the preview.
    const next = signatures(service.signature, { modelName: model?.name || model?.id || 'model', effort, lenses: useLenses(), lreviewVersion: lreviewStatus.version });
    return { type: 'state', repository: selectedRepository?.path, repositoryId: selectedRepository?.id, branch,
      section, commits: shown().map(c => ({ ...c, selected: selected.has(c.sha), merged: merged.has(c.sha), gerrit: linkOf(c) })),
      totalCommits: commits.length, mergedCount: commits.filter(c => merged.has(c.sha)).length, mergedBase, hideMerged,
      selectedCommits: shown().filter(c => selected.has(c.sha)), selected: checked().length, agent, model, effort, mode, lenses: useLenses(), notice, loadingModels,
      commitLimit: config().get('commitLimit', 30), autoOpenReports, autoPublish,
      usageStatistics: statistics.rows(),
      // Without limits: the client has no way to tell them.
      connections: connections.all().map(entry => ({ ...entry, pending: authActions.has(entry.agent),
        ...(entry.status === 'connected' && accountLimits.readers[entry.agent] ? { limits: accountLimits.get(entry.agent) } : {}) })),
      mcpSetup: Object.fromEntries(Object.keys(AGENTS).map(target => [target, { pending: mcpActions.has(target),
        ...mcpMessages.get(mcpKey(target)) }])),
      claudeAccounts: claudeAccounts.all().map(entry => ({ ...entry, inUse: accountInUse(entry.id), pending: accountActions.has(entry.id), signingIn: accountTerminals.has(entry.id) })),
      // Undefined is the main sign-in.
      claudeAccount: claudeAccountId ? claudeAccounts.get(claudeAccountId) : undefined, claudeStatus: agentStatus('claude'), agentStatus: agentStatus(agent),
      authBusy: authActions.size > 0, lreview: { ...lreviewStatus, problem: versionProblem('lreview', lreviewStatus) }, git: gitState, diffScope, unreadCount: unread().length,
      gerrit: { ...connection, problem: versionProblem('gerrit-cli', connection) }, gerritBotName: config().get('gerritBotName', ''),
      gerritSignatureDetails: config().get('gerritSignatureDetails', false) === true,
      gerritSignature: next.signature, ...(autoPublish && next.fullSignature ? { gerritAutoSignature: next.fullSignature } : {}),
      conflictReport: config().get('conflictReport', false) === true, lensPlan: lensPlan(),
      language: languageInfo(), gerritPatches: gerritPatches.get(), patchesTab, patchesLayout: patchesLayout(), queue: queueView(),
      queueFilters, queueDefaults: QUEUE_DEFAULTS, queueAuthors: chosenAuthors(queueAuthors, projectInfo?.project), gerritDashboard: { ...dashboardStatus, problem: versionProblem('gerrit-dashboard', dashboardStatus) },
      reviewLogId: logReview?.id,
      accountLimits: { ...limitsShown()[0].get(limitsShown()[1]), agent: active?.agent || agent },
      busy: starting || !!active, activeId: active?.id,
      history: local.map(historyRow), gerritHistory: online.map(historyRow),
      gerritRun: currentGerrit ? forView(currentGerrit) : undefined, historyTab, settingsTab,
      canClearHistory: entries.some(finished), publicationsDamaged: registry.damaged, run: current ? forView(current) : undefined,
      statsRun: review && (!finished(review) || (!statsCleared && !runWasRead(review))) ? forView(review) : undefined };
  };
  const update = () => {
    if (disposed) return;
    const key = draft();
    if (draftKey !== undefined && draftKey !== key) { setStatsCleared(true); reviewError = false; }
    draftKey = key;
    const snapshot = state();
    if (snapshot.section === 'history' && snapshot.historyTab === 'gerrit' && snapshot.gerritRun?.gerritPatch) void checkOtherAi(snapshot.gerritRun.gerritPatch);
    const shownReport = snapshot.section === 'history' ? (snapshot.historyTab === 'gerrit' ? snapshot.gerritRun : snapshot.run) : undefined;
    if (shownReport && !['running', 'cancelling'].includes(shownReport.status)) void checkReport(shownReport);
    const run = snapshot.statsRun;
    const notifications = unread();
    const done = run?.results?.filter(r => ['clean', 'findings'].includes(r.status)).length || 0;
    const partial = done > 0 && done < run.commits.length;
    const status = snapshot.busy ? 'running' : reviewError ? 'failed' : partial ? 'partial' : run?.status === 'completed' ? 'completed' :
      ['failed', 'interrupted'].includes(run?.status) ? 'failed' : notifications.length ? 'completed' : 'idle';
    const label = status === 'partial' ? t('{done} of {total} reviews completed', { done, total: run.commits.length }) :
      { running: t('Review in progress'), completed: t('Report ready'), failed: t('Review failed'), idle: t('Ready for review') }[status];
    statusBar.text = `${status === 'running' ? '$(search) ' : ''}$(check) Lustre Review Helper`;
    statusBar.color = { running: '#55aaff', completed: '#69b580', partial: '#ffba68', failed: '#ef7272', idle: '#a0a0a0' }[status];
    const notificationLabel = tn(notifications.length, '{n} new review result', '{n} new review results') + (notifications.length ? ':\n' + notifications.slice(0, 5).map(item =>
      `${new Date(item.startedAt).toLocaleString(translation.locale)} · ${reviewTitle(item)}`).join('\n') : '');
    statusBar.tooltip = notifications.length ? `${label}\n${notificationLabel}` : label; statusBar.accessibilityInformation = { label: `Lustre Review: ${label}` };
    void syncComments(snapshot);
    if (view) {
      // Some VS Code versions leave WebviewView activity behind on undefined.
      // A zero-valued badge replaces that activity and is not rendered.
      view.badge = { value: notifications.length, tooltip: notifications.length ? notificationLabel : '' };
      void view.webview.postMessage({ ...snapshot, reviewStatus: status, reviewStatusLabel: label });
    }
  };
  const error = e => { notice = e.message || String(e); output.appendLine(notice); update(); void vscode.window.showErrorMessage(notice); };
  const guarded = fn => (...args) => Promise.resolve().then(() => fn(...args)).catch(error);
  const command = (name, fn) => context.subscriptions.push(vscode.commands.registerCommand(`lustreReview.${name}`, guarded(fn)));
  const saveSelection = () => context.workspaceState.update(`selected:${selectedRepository.id}`, [...selected]);

  async function setSection(value, focus = false, tab) {
    if (value === null) value = 'review';
    // Sent to settings for a reason: open the category that holds the fix.
    if (value === 'settings' && SETTINGS_TABS.includes(tab)) { settingsTab = tab; await context.workspaceState.update('settingsTab', tab); }
    if (value !== null && !sections.includes(value)) return;
    // A finished batch stays on Review until the user moves to another section;
    // its reports stay NEW in Reports & History.
    const current = service.runs.get(currentReview);
    if (section === 'review' && value !== 'review' && current && finished(current)) setStatsCleared(true);
    section = value;
    await context.workspaceState.update('section', section);
    if (focus) await vscode.commands.executeCommand('lustreReview.review.focus');
    update();
    refreshLimits();
    if (section === 'settings') { void connections.refreshAll(); void refreshAccounts(); void checkLreview(); void checkGit(); void checkDashboard(); refreshMcp(); }
    if (section === 'gerritPatches') { void checkDashboard(); loadQueue(); }
  }

  async function refresh() {
    if (disposed) return;
    const sequence = ++refreshSequence;
    const previous = selectedRepository?.id;
    const gitExtension = vscode.extensions.getExtension('vscode.git');
    const gitApi = (await gitExtension.activate()).getAPI(1);
    const roots = [...gitApi.repositories.map(r => r.rootUri.fsPath),
      ...(vscode.workspace.workspaceFolders || []).filter(f => f.uri.scheme === 'file').map(f => f.uri.fsPath)];
    const resolved = await Promise.allSettled(roots.map(root => repositoryRoot(root)));
    if (disposed || sequence !== refreshSequence) return;
    service.setRepositories(resolved.filter(r => r.status === 'fulfilled').map(r => r.value));
    selectedRepository = service.repositories.find(r => r.id === previous) || service.repositories.find(r => r.id === context.workspaceState.get('repository')) || service.repositories[0];
    gerritPatches.setRepository(selectedRepository?.path, false);
    if (previous !== selectedRepository?.id) branch = '';
    const [next, nextBranch] = selectedRepository ? await Promise.all([
      service.commits(selectedRepository.id, config().get('commitLimit')),
      currentBranch(selectedRepository.path).catch(() => 'Branch unavailable'),
    ]) : [[], ''];
    if (disposed || sequence !== refreshSequence) return;
    const landed = selectedRepository && next.length ? await mergedCommits(selectedRepository.path, next).catch(() => ({ merged: new Set() })) : { merged: new Set() };
    if (disposed || sequence !== refreshSequence) return;
    const project = selectedRepository ? await repositoryProject(selectedRepository.path).then(value => ({ project: value }), e => ({ error: e.message })) : undefined;
    if (disposed || sequence !== refreshSequence) return;
    projectInfo = project;
    commits = next; mergedBase = landed.base; merged = landed.merged;
    branch = nextBranch;
    if (selectedRepository) {
      selected = new Set(context.workspaceState.get(`selected:${selectedRepository.id}`, shown().length ? [shown()[0].sha] : []));
      await context.workspaceState.update('repository', selectedRepository.id);
    } else selected.clear();
    await sweepHistory();
    await updateBranchMembers().catch(e => output.appendLine(`Reports & History: ${e.message}`));
    if (disposed || sequence !== refreshSequence) return;
    update();
    refreshMcp();
    loadQueue();
    checkLinks();
    for (const run of service.runs.values()) {
      if (finished(run) && !hiddenHistory.has(run.id) && service.repositories.some(repo => repo.id === run.repository)) void indexReports(run);
    }
  }

  async function chooseModel() {
    if (authActions.size) return;
    if (agentStatus(agent) !== 'connected') throw new Error(agent === 'claude' && claudeAccountId ? accountProblem(claudeAccountId) : t('Connect an agent in AI Settings first.'));
    const selectedAgent = agent, account = agent === 'claude' && claudeAccountId || null;
    const modelKey = choiceKey('model'), effortKey = choiceKey('effort');
    const sequence = ++modelSequence;
    const label = agentLabel(agent);
    loadingModels = true; notice = t('Loading {agent} models…', { agent: label }); update();
    try {
      const models = await service.models(true, selectedAgent, account);
      if (sequence !== modelSequence) return;
      const chosen = await vscode.window.showQuickPick(models.map(m => ({ label: m.name,
        description: m.id, detail: m.description, model: m })), { title: `Lustre Review Helper · ${t('{agent} model', { agent: label })}`, placeHolder: t('Models reported by the installed {agent} client', { agent: label }) });
      if (sequence !== modelSequence) return;
      if (chosen) {
        model = chosen.model;
        if (!model.efforts.includes(effort)) effort = '';
        await context.workspaceState.update(modelKey, model);
        await context.workspaceState.update(effortKey, effort);
      }
    } finally { if (sequence === modelSequence) { loadingModels = false; notice = ''; update(); } }
  }

  async function run() {
    if (authActions.size || starting || activeRun() || service.starting) return;
    // Acquire the UI lock before any asynchronous prerequisite check.
    starting = true; reviewError = false; notice = t('Preparing review…'); update();
    try {
      if (!selectedRepository) throw new Error(t('Choose a local Git repository in Local commits first.'));
      // Patches added a moment ago belong to this review; the rest of the
      // choice cannot change from here on.
      const failed = [...await gerritPatches.idle(), gerritPatches.follow(queueItems())].filter(Boolean);
      if (failed.length) throw new Error(failed.join('\n'));
      const batch = { repository: selectedRepository.id, commits: checked(), gerritPatches: gerritPatches.get().items };
      if (!batch.commits.length && !batch.gerritPatches.length) throw new Error(t('Select at least one local commit or add a Gerrit patch.'));
      await checkLreview(true);
      if (!lreviewStatus.installed) { await setSection('settings', true, 'utilities'); throw new Error(versionProblem('lreview', lreviewStatus) || t('Install lreview or set Lustre Review: Lreview Path in VS Code settings before reviewing.')); }
      if (agent === 'claude' && claudeAccountId && await claudeAccounts.check(claudeAccountId) !== 'connected') {
        await setSection('settings', true, claudeAccounts.has(claudeAccountId) ? 'accounts' : 'agent'); throw new Error(accountProblem(claudeAccountId));
      }
      if (agentStatus(agent) !== 'connected') { await setSection('settings', true, 'accounts'); throw new Error(t('Connect an agent in AI Settings first.')); }
      await setSection('review', true);
      if (!model) await chooseModel();
      if (!model) return;
      const review = await service.start({ ...batch, source: 'panel', agent, model: model.id, effort, mode, lenses: useLenses() });
      showReview(review);
      notice = '';
    } catch (error) { reviewError = true; throw error; }
    finally { starting = false; update(); }
  }

  const snapshots = new Map();
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider('lustre-review', {
    provideTextDocumentContent: uri => snapshots.get(uri.toString()) || '',
  }), vscode.workspace.onDidCloseTextDocument(doc => snapshots.delete(doc.uri.toString())));
  async function showSnapshot(name, content, line = 1) {
    const uri = vscode.Uri.from({ scheme: 'lustre-review', path: `/${name}`, query: String(Date.now()) });
    snapshots.set(uri.toString(), content);
    const document = await vscode.workspace.openTextDocument(uri);
    const position = new vscode.Position(Math.max(0, Math.min(line - 1, document.lineCount - 1)), 0);
    await vscode.window.showTextDocument(document, { preview: true, selection: new vscode.Range(position, position) });
  }

  async function syncComments(snapshot) {
    const report = snapshot.historyTab === 'gerrit' ? snapshot.gerritRun : snapshot.run;
    const result = report?.results?.[0], run = report && service.runs.get(report.runId);
    const wanted = run && ['clean', 'findings'].includes(result?.status) && result.sha && result.comments?.length && gitState.installed ?
      JSON.stringify([report.id, result.sha, result.comments.length, report.signature || '']) : '';
    if (wanted === commentsIdentity) return;
    commentsIdentity = wanted;
    const sequence = ++commentsSequence;
    if (!wanted) { reviewDiff.clear(); return; }
    try {
      await reviewDiff.show({ key: report.id, repo: run.repo, sha: result.sha, comments: result.comments,
        author: report.signature || '[AI review]' }, () => !disposed && sequence === commentsSequence);
    } catch (error) {
      if (sequence !== commentsSequence) return;
      reviewDiff.clear();
      output.appendLine(`Cannot show review comments: ${error.message}`);
    }
  }
  async function openReviewDiff(id, scope = diffScope, only) {
    const report = visibleReports(selectedRepository?.id).find(entry => entry.id === id);
    if (!report) throw new Error(t('Choose a review from Reports & History.'));
    const result = report.results?.[0];
    if (!result?.sha || !['clean', 'findings'].includes(result.status)) throw new Error(t('This review has no completed result to compare.'));
    await checkGit(true);
    if (!gitState.installed) throw new Error(gitState.status === 'outdated' ? t('Update Git to {version} or newer to open review diffs.', { version: gitState.minimum }) : t('Install Git to open review diffs.'));
    const run = service.runs.get(report.runId);
    const subject = report.subjects?.[0]?.subject || result.subject || result.sha.slice(0, 12);
    // Unresolved discussions of the reviewed patchset, for this diff only.
    const patch = report.gerritPatch;
    const discussions = patch ? findGerritCli().then(binary => readComments(binary, patch.number, run.repo))
      .then(data => forPatchset(data, patch.patchset, result.comments || []))
      .catch(error => { output.appendLine(`Gerrit comments for #${patch.number}: ${error.message}`); return null; }) : undefined;
    await reviewDiff.open({ key: report.id, repo: run.repo, sha: result.sha, comments: result.comments || [], discussions,
      author: report.signature || '[AI review]', scope: ['commented', 'all'].includes(scope) ? scope : diffScope, ...(only ? { only } : {}),
      title: `${t('Review')} · ${subject}${report.gerritPatch ? ` · PS ${report.gerritPatch.patchset}` : ''}` });
  }

  command('openGerritThread', async thread => {
    const target = reviewDiff.discussionTargets.get(thread);
    const report = target && visibleReports().find(entry => entry.id === target.key);
    if (!report?.gerritPatch) throw new Error(t('This Gerrit discussion is unavailable.'));
    const run = service.get(report.runId), patch = report.gerritPatch;
    const content = await readThread(await findGerritCli(), patch, target.id, run.repo);
    await showSnapshot(`Gerrit-${patch.number}-PS${patch.patchset}-${target.id}.txt`, content);
  });

  const shownReport = () => { const { gerritRun, run } = state(); return historyTab === 'gerrit' ? gerritRun : run; };
  // The change whose conflicts the card of a report can check. A local commit
  // has one while Gerrit holds this very commit as the current patchset: the
  // conflicts of another version say nothing about the reviewed one.
  const reportChange = report => {
    if (report.gerritPatch) return report.gerritPatch;
    const { link } = report.gerritState;
    return link.state === 'current' ? { number: link.number, project: projectInfo.project } : undefined;
  };
  async function checkPatchConflicts(id, other) {
    const report = shownReport(), patch = report?.id === id ? reportChange(report) : undefined;
    if (!patch) return;
    // The conflicts found beside the review stand until a new check.
    const saved = report.results?.[0]?.conflicts;
    const previous = conflictScan?.id === id ? conflictScan : saved?.data ? { data: saved.data } : undefined;
    if (previous?.busy) return;
    const pair = previous?.data?.rows.find(item => item.number === other && item.kind === 'merge');
    if (other !== undefined && !pair) return;
    conflictRequest?.abort();
    const request = new AbortController();
    conflictRequest = request;
    const scan = { id, busy: true, data: previous?.data };
    conflictScan = scan;
    update();
    try {
      const { summary, hunks } = await readConflicts(await findGerritCli(), patch, report.repo, { other, signal: request.signal });
      if (request.signal.aborted) return;
      // The link of a local commit can be some minutes old.
      if (!report.gerritPatch && summary.revision !== report.reportSha) {
        scan.data = undefined;
        scan.error = t('Gerrit now has another version of this commit: PS {ps}.', { ps: summary.ps });
        return;
      }
      scan.data = summary;
      if (!pair) return;
      const fresh = summary.rows.find(item => item.number === other && item.kind === 'merge');
      if (summary.tip !== previous.data.tip || summary.revision !== previous.data.revision || summary.ps !== previous.data.ps ||
          !fresh || fresh.revision !== pair.revision || fresh.ps !== pair.ps) {
        scan.error = t('The branch or patchsets changed. Select a conflict from the updated results.');
      } else if (!hunks) {
        scan.error = t('Gerrit CLI returned no text hunks for this pair.');
      } else if (section === 'history' && shownReport()?.id === id) {
        await showSnapshot(`Gerrit-${patch.number}-PS${summary.ps}-${other}-PS${fresh.ps}.diff`, hunks);
      }
    } catch (error) {
      if (!request.signal.aborted) scan.error = error.message;
    } finally {
      if (conflictRequest === request) { conflictRequest = undefined; scan.busy = false; if (!disposed) update(); }
    }
  }

  const connectionFile = path.join(storage, 'connection.json');
  const runtime = path.join(context.globalStorageUri.fsPath, 'mcp-runtime');
  await fs.mkdir(runtime, { recursive: true });
  for (const file of ['redact.js', 'bridge.js', 'mcp.js']) await fs.copyFile(path.join(context.extensionPath, 'src', file), path.join(runtime, file));
  // The review chosen on the open Reports & History tab, for agents.
  const selectedReport = () => {
    if (!selectedRepository) return undefined;
    const entries = visibleReports(selectedRepository.id).filter(report => !!report.gerritPatch === (historyTab === 'gerrit'));
    const chosen = historyTab === 'gerrit' ? selectedGerritRun : selectedRun;
    return chosen ? entries.find(report => report.id === chosen) || entries.find(report => report.runId === chosen) : undefined;
  };
  // What agents read beyond the review service: the Gerrit state the panels
  // show, for the repository an agent names.
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function agentProject(repositoryId) {
    const repo = service.repository(repositoryId);
    if (repo.id === selectedRepository?.id && projectInfo) {
      if (projectInfo.project) return { repo, project: projectInfo.project };
      throw new Error(projectInfo.error || 'This repository has no Gerrit project.');
    }
    return { repo, project: await repositoryProject(repo.path) };
  }
  const changeUrl = (project, number) => `${GERRIT_ORIGIN}/c/${project}/+/${number}`;
  const agentVotes = votes => (votes || []).map(({ name, value, me }) => ({ name, value, ...(me ? { me: true } : {}) }));
  const agentCi = live => ({ ...(live.build ? { build: live.build } : {}), ...(live.tests ? { tests: live.tests } : {}),
    ...(live.failedTests?.length ? { failed_tests: live.failedTests } : {}), ...(live.votes ? { votes: agentVotes(live.votes) } : {}) });
  const agentLink = (project, view) => ({ link: view.state, ...(view.reason ? { reason: { changeId: 'no Change-Id', missing: 'not on Gerrit', project: 'no Gerrit project' }[view.reason] || view.reason } : {}),
    ...(view.number ? { change: view.number, url: changeUrl(project, view.number) } : {}), ...(view.ps ? { patchset: view.ps } : {}),
    ...(view.branch ? { branch: view.branch } : {}), ...(view.conflict ? { merge_conflict: true } : {}) });
  // A report's Gerrit state, as General information shows it. Waits for a
  // read in progress (at most 20 s), else gives what is known.
  async function agentReportState(report) {
    if (!report || !report.results?.[0] || !['clean', 'findings'].includes(report.results[0].status)) return undefined;
    await Promise.race([Promise.all([checkReport(report), report.gerritPatch ? checkOtherAi(report.gerritPatch) : undefined]), pause(20000)]).catch(() => {});
    const live = reportGerrit(report), result = report.results[0];
    if (live.kind === 'gerrit') {
      // Outdated as General information shows it: a newer patchset touches a file with findings.
      const message = file => ['/COMMIT_MSG', 'COMMIT_MSG', 'COMMIT_MESSAGE'].includes(file) ? '/COMMIT_MSG' : file;
      const patch = report.gerritPatch, files = new Set((result.comments || []).map(comment => message(comment.file)));
      const changed = live.changed || [], touched = changed.filter(file => files.has(message(file)));
      const newer = live.current > live.reviewed, others = otherAiReviews(patch);
      return { change: live.number, url: changeUrl(patch.project, live.number), reviewed_patchset: live.reviewed,
        ...(live.current ? { current_patchset: live.current } : {}), ...(live.status ? { status: live.status } : {}), newer_patchset: newer,
        ...(newer && live.changed ? { files_changed_since_review: changed, findings_may_be_outdated: touched.length > 0 } : {}),
        ...(live.conflict ? { merge_conflict: true } : {}), ...agentCi(live), ...(live.replyAt ? { owner_replied_at: live.replyAt } : {}),
        published: publication.get(report.runId, report.reportSha).status === 'posted',
        ...(others ? { other_ai_reviews: others } : {}), ...(live.loading ? { note: 'Gerrit did not answer in time; ask again shortly.' } : {}) };
    }
    if (live.link.state === 'checking') return { link: 'checking', note: 'Gerrit did not answer in time; ask again shortly.' };
    return { ...agentLink(projectInfo?.project, live.link), ...(live.current ? { current_patchset: live.current } : {}),
      ...(live.status ? { status: live.status } : {}), ...agentCi(live) };
  }
  const QUEUE_STATE = { newps: 'new_patchset', replied: 'owner_replied', rebased: 'rebased_comments_open', conflict: 'merge_conflict', author: 'waiting_for_author', kept: 'updated_my_plus_one_kept',
    mine: 'my_plus_one', ready: 'ready_for_landing' };
  const QUEUE_UPDATE = { rebase: 'rebase only', message: 'commit message only', code: 'code' };
  const agentQueueItem = (project, item) => {
    const marks = queueMarks(project, item);
    return { change: item.number, patchset: item.ps, subject: item.subject, owner: item.owner, branch: item.branch, url: changeUrl(project, item.number),
      ...(item.kind !== 'waiting' ? { state: QUEUE_STATE[item.kind], my_patchset: item.myPs, ...(item.update ? { changed_since: QUEUE_UPDATE[item.update] } : {}) } : {}), ...(item.myVote ? { my_vote: item.myVote } : {}),
      ci: item.ci, ...agentCi(item), ...(waitsForBuild(item) ? { build_requested_at: item.buildAsked } : {}), unresolved_comments: item.unresolved, ready_for_landing: item.ready, ...(item.kind !== 'waiting' && !item.conflictAt ? { merge_conflict: 'not checked yet' } : {}),
      ...(item.replyAt ? { owner_replied_at: item.replyAt } : {}), ...(item.updated ? { updated_at: item.updated } : {}),
      ...(marks.published ? { ai_review: 'published', ai_review_published_at: marks.published.postedAt } : {}),
      ...(marks.aiReady ? { ai_review: marks.aiReady.here ? 'ready in this window, not published' : 'ready in another VS Code window, not published' } : {}),
      ...(item.aiOthers?.length ? { other_ai_reviews: item.aiOthers.map(({ author, signature, count, at }) => ({ author, signature, count, at })) } : {}) };
  };
  const bridge = await startBridge(service, connectionFile, {
    findReviews: args => findReviews(service, args, { stateOf: (run, key) => agentReportState(patchReports(run).find(report => report.reportSha === key)) }),
    selectedReview: async () => {
      const report = selectedReport();
      if (!report) return null;
      const state = await agentReportState(report).catch(() => undefined);
      return reviewDetails(service, service.runs.get(report.runId), report, { tab: historyTab,
        ...(report.gerritPatch ? { published: publication.get(report.runId, report.reportSha).status === 'posted' } : {}),
        ...(state ? { gerrit_state: state } : {}) });
    },
    reviewReports: async id => {
      const run = service.runs.get(id);
      if (!run || !finished(run)) return {};
      const reports = await Promise.all(patchReports(run).filter(report => report.results?.[0]).map(async report => {
        const state = await agentReportState(report).catch(() => undefined);
        return { commit: report.reportSha, ...(report.gerritPatch ? { gerrit: { change: report.gerritPatch.number, patchset: report.gerritPatch.patchset } } : {}),
          status: report.results[0].status, ...(state ? { gerrit_state: state } : {}) };
      }));
      return reports.length ? { reports } : {};
    },
    commitLinks: async (repositoryId, commits) => {
      let target;
      try { target = await agentProject(repositoryId); } catch { return commits; }
      const { repo, project } = target;
      // Fresh links, as Local commits shows them; a slow Gerrit leaves the last known ones.
      await Promise.race([checkCommits(project, repo.path, commits), pause(15000)]).catch(() => {});
      return commits.map(commit => commit.changeId ? { ...commit, gerrit: agentLink(project, links.view(project, located(repo.path, commit))) } : commit);
    },
    gerritQueue: async ({ repository, refresh = false } = {}) => {
      const { repo, project } = await agentProject(repository);
      const data = await queue.settled(project, repo.path, { refresh });
      const running = data.refreshing ? { refreshing: true, note: 'Gerrit is still being read. Call get_gerrit_queue again without refresh to wait for the result.' } : {};
      if (!data.loaded && data.refreshing) return { repository: repo.id, project, ...running };
      if (!data.loaded) throw new Error(`${data.error || 'The Gerrit queue could not be read. Check gerrit-dashboard in AI Settings > Utilities.'} To try again, call get_gerrit_queue with refresh: true.`);
      return { repository: repo.id, project, refreshed_at: data.refreshedAt, ...running, ...(data.account ? { account: data.account } : {}),
        ...(data.error ? { refresh_error: data.error } : {}),
        waiting_review: data.waiting.map(item => agentQueueItem(project, item)), in_progress: data.progress.map(item => agentQueueItem(project, item)) };
    },
  }, { version: require(path.join(context.extensionPath, 'package.json')).version });
  async function refreshMcpTarget(target, force = false) {
    if (disposed || !selectedRepository || mcpActions.has(target)) return;
    const repository = selectedRepository, key = mcpKey(target, repository);
    const previous = mcpChecks.get(key);
    if (!force && (previous?.pending || Date.now() - (previous?.checkedAt || 0) < 30000)) return;
    previous?.controller.abort();
    const check = { controller: new AbortController(), pending: true };
    mcpChecks.set(key, check);
    // Preserve the last verified state while checking again in the background.
    if (!mcpMessages.has(key)) mcpMessages.set(key, { status: 'checking', message: t('Checking saved MCP settings…') });
    update();
    try {
      const status = await checkMcp({ agent: target, binary: target === 'codex' ? await finders[target]() : undefined,
        repository: repository.path, runtime, connectionFile, signal: check.controller.signal });
      if (!disposed && mcpChecks.get(key) === check && !mcpActions.has(target)) mcpMessages.set(key, status);
    } catch {
      if (!disposed && mcpChecks.get(key) === check) mcpMessages.set(key, { status: 'unknown', message: t('Could not check saved MCP settings. Refresh connections to retry.') });
    } finally {
      if (mcpChecks.get(key) === check) { check.pending = false; check.checkedAt = Date.now(); update(); }
    }
  }
  function refreshMcp(force = false) {
    for (const target of Object.keys(AGENTS)) void refreshMcpTarget(target, force);
  }
  async function mcpConfig() {
    const text = `# Add this block to ~/.codex/config.toml, then start a new Codex chat.\n` +
      `# Keep this trusted VS Code workspace open. No API key is stored here.\n` +
      `[mcp_servers.lreview_vscode]\ncommand = ${JSON.stringify(process.execPath)}\n` +
      `args = ${JSON.stringify([path.join(runtime, 'mcp.js'), '--connection', connectionFile])}\n` +
      `tool_timeout_sec = 60\n\n[mcp_servers.lreview_vscode.env]\nELECTRON_RUN_AS_NODE = "1"\n`;
    const document = await vscode.workspace.openTextDocument({ content: text, language: 'toml' });
    await vscode.window.showTextDocument(document);
  }
  async function setupMcp(target) {
    if (!Object.hasOwn(AGENTS, target) || mcpActions.has(target)) return;
    if (starting || activeRun()) throw new Error(t('Wait for the current review before connecting self-review.'));
    if (!selectedRepository) throw new Error(t('Open a Git repository before connecting self-review.'));
    const repository = selectedRepository;
    const key = mcpKey(target, repository);
    mcpChecks.get(key)?.controller.abort(); mcpChecks.delete(key);
    mcpActions.add(target); mcpMessages.delete(key); update();
    try {
      const connection = { agent: target, binary: await finders[target](), repository: repository.path, runtime, connectionFile };
      await connectMcp(connection);
      // The CLI may end well and still leave the connection switched off.
      const saved = await checkMcp(connection);
      if (!saved.configured) throw new Error(t('Self-review is not connected yet. {message}', { message: saved.message }));
      mcpMessages.set(key, { status: 'configured', configured: true, message: t('Configured. Start a new agent chat and keep this VS Code window open.') });
      mcpChecks.set(key, { controller: new AbortController(), pending: false, checkedAt: Date.now() });
    } catch (error) { mcpMessages.set(key, { configured: false, message: error.message }); throw error; }
    finally { mcpActions.delete(target); update(); }
  }

  function showLogs() {
    const id = state().reviewLogId;
    const run = id ? service.get(id) : undefined;
    logRun = run?.id;
    output.clear(); output.append(run ? service.get(run.id).log : 'No review selected.'); output.show();
  }
  async function markRead(ids) {
    for (const id of ids) readReports.add(id);
    await context.workspaceState.update('readReports', [...readReports]);
    const current = service.runs.get(currentReview);
    if (current && finished(current) && runWasRead(current)) setStatsCleared(true);
    update();
  }
  async function clearHistory() {
    if (!selectedRepository) return;
    const ids = [...service.runs.values()].filter(run => run.repository === selectedRepository.id && finished(run)).map(run => run.id);
    for (const id of ids) hiddenHistory.add(id);
    await context.workspaceState.update('hiddenHistory', [...hiddenHistory]);
    await registry.forget(ids).catch(error => output.appendLine(`Published reviews: ${error.message}`));
    selectedRun = undefined; selectedGerritRun = undefined;
    await markRead(ids);
  }
  async function resetStatistics() {
    if (starting || activeRun()) throw new Error(t('Wait for the current review to finish before resetting statistics.'));
    await statistics.reset();
    update();
  }
  async function openReports(id = state().run?.id, manual = true) {
    if (disposed) return;
    if (!id) throw new Error(t('Choose a report from Reports & History.'));
    // A report opened while the batch was running does not open again at its end.
    const reports = visibleReports().filter(report => manual ? report.id === id : report.runId === id && !wasRead(report));
    if (manual && !reports.length) throw new Error(t('Choose a report from Reports & History.'));
    let opened = 0;
    const failures = [];
    for (const report of reports) {
      try {
        const files = await service.reportFiles(report.runId, report.reportSha);
        reportAvailability.set(report.id, files.length > 0);
        if (manual && !files.length) throw new Error(t('No Markdown report is available for this review. Inspect its history and log.'));
        for (const file of files) {
          if (disposed) return;
          const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
          if (disposed) return;
          await vscode.window.showTextDocument(document, { preview: false, preserveFocus: opened > 0 });
          ++opened;
        }
        // Acknowledge only reports that the editor actually opened, including
        // automatic tabs. A failed tab must remain discoverable as NEW.
        if (files.length) await markRead([report.id]);
      } catch (error) { failures.push(error.message); }
    }
    update();
    if (failures.length) throw new Error(failures.join('\n'));
  }
  // A finished patch in the Review list: its report in Reports & History, or the
  // log when its review failed.
  async function openBatchReport(key) {
    const run = service.runs.get(currentReview);
    if (!run || typeof key !== 'string' || !run.commits?.includes(key)) return;
    const result = run.results?.find(item => resultKey(item) === key);
    if (!result) {
      if (run.progress?.items?.[key]?.state === 'failed') showLogs();
      return;
    }
    if (!['clean', 'findings'].includes(result.status)) { showLogs(); return; }
    const report = visibleReports(run.repository).find(entry => entry.runId === run.id && entry.reportSha === key);
    if (!report) return;
    if (report.gerritPatch) { selectedGerritRun = report.id; historyTab = 'gerrit'; } else { selectedRun = report.id; historyTab = 'local'; }
    await setSection('history');
  }
  // The unpublished AI review of a change's current patchset: in this window
  // it opens in Reports & History; another window has to publish its own.
  async function openAiReview(number) {
    const item = queueItems().find(entry => entry.number === number), project = projectInfo?.project;
    if (!item || !project) return;
    const ready = registry.ready(project, item.number, item.ps).filter(entry => !hiddenHistory.has(entry.run));
    const report = visibleReports(selectedRepository?.id).find(entry => entry.gerritPatch?.number === item.number &&
      entry.gerritPatch.patchset === item.ps && ready.some(saved => saved.run === entry.runId));
    if (report) { selectedGerritRun = report.id; historyTab = 'gerrit'; await setSection('history'); return; }
    const other = ready.find(entry => !service.runs.has(entry.run)) || ready[0];
    if (!other) { update(); throw new Error(t('No unpublished AI review of PS {ps} for change #{number} is available.', { ps: item.ps, number: item.number })); }
    const action = other.folder && other.folder !== selectedRepository?.path ? t('Open folder') : undefined;
    const choice = await vscode.window.showInformationMessage(other.folder ?
      t('The AI review of PS {ps} for change #{number} is in another VS Code window ({folder}). Publish it from that window.', { ps: item.ps, number: item.number, folder: other.folder }) :
      t('The AI review of PS {ps} for change #{number} is in another VS Code window. Publish it from that window.', { ps: item.ps, number: item.number }), ...(action ? [action] : []));
    if (choice === action && action) await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(other.folder), { forceNewWindow: true });
  }
  // Sends one report, for the button and for automatic publishing alike.
  async function publishReport(report, options) {
    // A second click in this window belongs to the send already in progress.
    if (sendingReports.has(report.id)) return;
    sendingReports.set(report.id, report.runId);
    try { return await sendReport(report, options); }
    finally { sendingReports.delete(report.id); }
  }
  async function sendReport(report, options) {
    const patch = report.gerritPatch;
    const environment = await gerritEnvironment(service.runs.get(report.runId).repo);
    const reservation = await registry.reserve(patch, { run: report.runId, draft: draftsOnly(environment) });
    if (reservation.busy) {
      update();
      throw new Error(reservation.uncertain ? t('Publication status is uncertain. Check the patch in Gerrit before retrying.') : t('Another VS Code window is publishing this patchset.'));
    }
    const { earlier } = reservation;
    if (earlier?.run === report.runId) return 'posted';
    if (earlier) {
      update();
      const values = { ps: patch.patchset, number: patch.number, date: new Date(earlier.postedAt).toLocaleString(translation.locale), signature: earlier.signature };
      throw new Error(earlier.signature ? t('PS {ps} of change #{number} was already published {date} by another review as {signature}. A patchset gets one AI review.', values) :
        t('PS {ps} of change #{number} was already published {date} by another review. A patchset gets one AI review.', values));
    }
    try {
      await publication.publish(report.runId, report.reportSha, { ...options, environment });
    } finally {
      const run = service.runs.get(report.runId);
      await registry.record(run, reservation, { uncertain: UNCONFIRMED.has(run?.publications?.[report.reportSha]?.status) });
      update();
    }
    const { status } = publication.get(report.runId, report.reportSha);
    if (status === 'posted') {
      await queue.markReviewed(patch.project, patch.number, patch.patchset).catch(error => output.appendLine(`Gerrit reviews: ${error.message}`));
    }
    return status;
  }
  async function publishGerrit(id) {
    const report = visibleReports(selectedRepository?.id).find(report => report.id === id && report.gerritPatch);
    if (!report) throw new Error(t('Choose a Gerrit report from Reports & History.'));
    await publishReport(report);
    notice = ''; update();
  }
  // What the user found in Gerrit after a publication nobody confirmed.
  async function settlePublication(id, published) {
    const report = visibleReports(selectedRepository?.id).find(report => report.id === id && report.gerritPatch);
    if (!report || typeof published !== 'boolean' || publication.get(report.runId, report.reportSha).status !== 'unknown') { update(); return; }
    if (!published) {
      const values = { ps: report.gerritPatch.patchset, number: report.gerritPatch.number }, again = t('Allow');
      const answer = await vscode.window.showWarningMessage(t('Allow publishing PS {ps} of change #{number} again?', values), { modal: true,
        detail: t('Only when Gerrit has neither the comments nor the drafts of this review. A second publication repeats them.') }, again);
      if (answer !== again) return;
    }
    await publication.settle(report.runId, report.reportSha, published);
    notice = ''; update();
  }
  // The shared record of publications cannot be read: nothing is sent until the
  // user lets it be rebuilt. The damaged file is kept.
  async function restorePublications() {
    const copy = await registry.restore([...service.runs.values()]);
    await publication.sync();
    update();
    if (copy) void vscode.window.showInformationMessage(t('The record of published reviews was rebuilt from the file and the saved reviews. The damaged file is kept as {file}.', { file: copy }));
  }
  let damageShown = false;
  async function warnDamaged() {
    if (!registry.damaged || damageShown || disposed) return;
    damageShown = true;
    const restore = t('Restore');
    const answer = await vscode.window.showWarningMessage(t('The record of published reviews is damaged, so nothing is published: a review could be sent twice. Restore it first.'), restore);
    if (answer === restore) await restorePublications();
  }
  // The choice on Review: every patch a finished batch reviewed goes to Gerrit
  // as if its button were clicked. No sooner, as lreview writes the file it
  // posts from when the batch ends. A cancelled batch is left to the user.
  async function publishFinished(run, generation) {
    const allowed = () => !disposed && autoPublish && generation === publishGeneration;
    if (!allowed() || run.status === 'cancelled') return;
    const ready = patchReports(run).filter(report => report.gerritPatch && ['clean', 'findings'].includes(report.results?.[0]?.status));
    if (!ready.length) return;
    const names = { posted: [], drafted: [] }, failures = [];
    publishingRuns.add(run.id);
    notice = t('Publishing to Gerrit…'); update();
    try {
      // Asked now: a review can take an hour, and its repository need not be the chosen one.
      const { status: connection } = await gerritReady(run.repo);
      if (!allowed()) { notice = ''; update(); return; }
      if (connection !== 'connected') throw new Error(t('Gerrit CLI is not connected, so the finished reviews were not published. Publish them from Reports & History.'));
      for (const report of ready) {
        if (!allowed()) break;
        const name = `#${report.gerritPatch.number} PS ${report.gerritPatch.patchset}`;
        // Not the agent the user chose for this review: the user decides.
        if (report.fallbackFrom) {
          failures.push(`${name}: ${t('{from} refused this review, so lreview used {agent} instead. Check it, then publish it from Reports & History.', { from: agentLabel(report.fallbackFrom), agent: agentLabel(report.agent) })}`);
          continue;
        }
        try { names[await publishReport(report, { automatic: true, allowed })]?.push(name); }
        catch (e) { failures.push(`${name}: ${e.message}`); }
      }
    } finally { publishingRuns.delete(run.id); void sweepHistory(); }
    if (disposed) return;
    if (failures.length) throw new Error(t('Not published automatically. {list}', { list: failures.join(' ') }));
    notice = [names.posted.length ? t('Published to Gerrit: {list}.', { list: names.posted.join(', ') }) : '',
      names.drafted.length ? t('Saved as private drafts in Gerrit: {list}.', { list: names.drafted.join(', ') }) : ''].filter(Boolean).join(' ');
    update();
  }
  async function claudeAccount(action, id, name) {
    if (action === 'add') { notice = ''; await claudeAccounts.add(name); update(); return; }
    if (!claudeAccounts.has(id) || !['login', 'logout', 'remove'].includes(action) || accountActions.has(id)) return;
    if (action === 'login' && accountTerminals.has(id)) { accountTerminals.get(id).show(); return; }
    const free = () => { if (action !== 'login' && accountInUse(id)) throw new Error(t('Wait for the current review before changing agent accounts.')); };
    free();
    const account = claudeAccounts.get(id).name;
    if (action === 'remove') {
      const remove = t('Remove');
      const answer = await vscode.window.showWarningMessage(t('Remove the Claude Code account {name}?', { name: account }), { modal: true,
        detail: t('It is signed out on this computer and its folder is deleted. The main sign-in and your other accounts stay.') }, remove);
      if (answer !== remove || !claudeAccounts.has(id) || accountActions.has(id)) return;
      free();
    }
    accountActions.add(id); notice = ''; update();
    try {
      if (action === 'login') {
        const { binary, args, env } = await claudeAccounts.loginCommand(id);
        const terminal = vscode.window.createTerminal({ name: t('{agent} sign in', { agent: `Claude Code (${account})` }), shellPath: binary, shellArgs: args, env });
        accountTerminals.set(id, terminal);
        context.subscriptions.push(terminal); terminal.show();
      } else {
        // A sign-in still waiting for the browser would come back later.
        const terminal = accountTerminals.get(id);
        accountTerminals.delete(id); terminal?.dispose();
        if (action === 'logout') await claudeAccounts.logout(id); else await claudeAccounts.remove(id);
      }
    } finally { accountActions.delete(id); update(); }
  }
  async function authenticate(target, action) {
    if (!Object.hasOwn(AGENTS, target) || !['login', 'logout'].includes(action) || authActions.has(target)) return;
    if (starting || activeRun()) throw new Error(t('Wait for the current review before changing agent accounts.'));
    if (action === 'login' && loginTerminals.has(target)) { loginTerminals.get(target).show(); return; }
    authActions.add(target); update();
    try {
      notice = '';
      if (action === 'logout') {
        await connections.logout(target);
        if (connections.get(target).status === 'connected') notice = t('{agent} still reports an authenticated account. Check credentials supplied by your environment or managed configuration.', { agent: AGENTS[target].name });
      }
      else {
        const { binary, args } = await connections.commandFor(target, 'login');
        const terminal = vscode.window.createTerminal({ name: t('{agent} sign in', { agent: AGENTS[target].name }),
          shellPath: binary, shellArgs: args,
          env: { AUGMENT_DISABLE_AUTO_UPDATE: '1' } });
        loginTerminals.set(target, terminal);
        context.subscriptions.push(terminal); terminal.show();
      }
    } finally {
      authActions.delete(target); service.modelCache.delete(target);
      accountLimits.invalidate(); update(); refreshLimits();
    }
  }

  command('refresh', refresh);
  command('repository', async () => {
    editable();
    await refresh();
    const pick = await vscode.window.showQuickPick(service.repositories.map(r => ({ label: r.name, description: r.path, repo: r })));
    if (pick) { editable(); selectedRepository = pick.repo; selectedRun = undefined; await refresh(); }
  });
  command('selectAll', async () => { editable(); if (selectedRepository) { selected = new Set(shown().map(c => c.sha)); await saveSelection(); update(); } });
  command('toggleMerged', async () => {
    editable();
    hideMerged = !hideMerged;
    await context.workspaceState.update('hideMerged', hideMerged);
    // Only visible commits can be selected: hiding merged ones deselects them.
    if (hideMerged && selectedRepository && [...selected].some(sha => merged.has(sha))) {
      selected = new Set([...selected].filter(sha => !merged.has(sha))); await saveSelection();
    }
    update();
    checkLinks();
  });
  command('clearSelection', async () => { editable(); if (selectedRepository) { selected.clear(); await saveSelection(); update(); } });
  command('model', chooseModel);
  command('run', run);
  command('mcpConfig', mcpConfig);
  for (const target of Object.keys(AGENTS)) command(`connect${target[0].toUpperCase()}${target.slice(1)}`, () => setupMcp(target));
  command('logs', showLogs);
  command('settings', () => setSection('settings', true));
  // The version left of the gear in the view's title opens what changed in it.
  command('version', () => vscode.commands.executeCommand('markdown.showPreview', vscode.Uri.joinPath(context.extensionUri, 'CHANGELOG.md')));
  command('status', async () => {
    const next = unread()[0];
    if (next && !activeRun()) {
      selectedRepository = service.repositories.find(repo => repo.id === next.repository);
      if (next.gerritPatch) { selectedGerritRun = next.id; historyTab = 'gerrit'; } else { selectedRun = next.id; historyTab = 'local'; }
      await refresh();
      await setSection('history', true);
    } else await setSection('review', true);
  });
  command('reports', () => openReports());
  command('augmentSetup', () => setSection('settings', true, 'accounts'));
  // A commit in Local commits opens in the diff editor Reports & History uses.
  command('showCommit', async sha => {
    const commit = commits.find(c => c.sha === sha);
    if (!commit) throw new Error(t('Unknown commit.'));
    await reviewDiff.openCommit({ repo: selectedRepository.path, sha, title: `${t('Commit {sha}', { sha: commit.shortSha })} · ${commit.subject}` });
  });
  context.subscriptions.push(vscode.window.registerWebviewViewProvider('lustreReview.review', {
    resolveWebviewView(webviewView) {
      view = webviewView;
      view.onDidDispose?.(() => { if (view === webviewView) view = undefined; });
      view.onDidChangeVisibility?.(refreshLimits);
      view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')] };
      view.webview.html = reviewHtml(view.webview, vscode, context.extensionUri, translation, languageInfo());
      context.subscriptions.push(view.webview.onDidReceiveMessage(guarded(async message => {
        switch (message?.type) {
          case 'ready': update(); refreshLimits(); void connections.refreshAll(); void refreshAccounts(); void checkLreview(); void checkGit(); void checkDashboard(); refreshMcp(); loadQueue(); break;
          case 'limits': refreshLimits(); break;
          case 'section': await setSection(message.value); break;
          case 'selection':
            if (message.repository !== selectedRepository?.id || typeof message.checked !== 'boolean' || !shown().some(c => c.sha === message.sha)) break;
            // Resend state so a checkbox clicked during a review shows the kept selection.
            if (starting || activeRun()) { update(); break; }
            if (message.checked) selected.add(message.sha); else selected.delete(message.sha);
            await saveSelection(); update();
            break;
          case 'refresh': case 'repository': case 'selectAll': case 'clearSelection': case 'toggleMerged':
            await vscode.commands.executeCommand(`lustreReview.${message.type}`); break;
          case 'showCommit':
            if (message.repository === selectedRepository?.id) await vscode.commands.executeCommand('lustreReview.showCommit', message.sha);
            break;
          case 'model': await chooseModel(); break;
          case 'agent':
            if (!activeRun() && !starting && (connections.get(message.value).status === 'connected' || message.value === 'claude' && otherClaude()) && message.value !== agent) {
              ++modelSequence; loadingModels = false; notice = '';
              agent = message.value; model = savedModel(); effort = savedEffort();
              await context.workspaceState.update('agent', agent); update();
              refreshLimits();
              if (!model && agentStatus(agent) === 'connected') await chooseModel();
            }
            break;
          case 'claudeAccountChoice': {
            const chosen = message.value === '' ? undefined : message.value;
            // Resend state so that a refused choice does not stay on the page.
            if (activeRun() || starting || service.starting || chosen === claudeAccountId || (chosen !== undefined && !claudeAccounts.has(chosen)) ||
                claudeStatus(chosen) !== 'connected') { update(); break; }
            ++modelSequence; loadingModels = false; notice = '';
            claudeAccountId = chosen;
            if (agent === 'claude') { model = savedModel(); effort = savedEffort(); }
            await context.workspaceState.update('claudeAccount', chosen); update();
            refreshLimits();
            if (agent === 'claude' && !model) await chooseModel();
            break;
          }
          case 'run': await run(); break;
          case 'cancel': if (activeRun()) await service.cancel(activeRun().id); break;
          case 'mcp': await mcpConfig(); break;
          case 'connectMcp': await setupMcp(message.agent); break;
          case 'logs': showLogs(); break;
          case 'reports': await openReports(); break;
          case 'openBatchReport': await openBatchReport(message.key); break;
          case 'gerritReports': await openReports(message.id || state().gerritRun?.id); break;
          case 'publishGerrit': await publishGerrit(message.id); break;
          case 'settlePublication': await settlePublication(message.id, message.published); break;
          case 'restorePublications': await restorePublications(); break;
          case 'checkConflicts': await checkPatchConflicts(message.id, message.other); break;
          case 'cancelConflicts': if (conflictScan?.id === message.id) conflictRequest?.abort(); break;
          case 'autoOpenReports':
            if (typeof message.value === 'boolean') {
              autoOpenReports = message.value;
              await context.workspaceState.update('autoOpenReports', autoOpenReports); update();
            }
            break;
          case 'autoPublish':
            if (typeof message.value === 'boolean') {
              if (!message.value) publishGeneration++;
              autoPublish = message.value;
              await context.workspaceState.update('autoPublish', autoPublish); update();
            }
            break;
          case 'clearHistory': await clearHistory(); break;
          case 'resetStatistics': await resetStatistics(); break;
          case 'clearNotifications': await markRead(unread().map(run => run.id)); break;
          case 'lreviewDownload': case 'lreviewHelp': await vscode.env.openExternal(vscode.Uri.parse(LREVIEW_URL)); break;
          case 'gitDownload': case 'gitHelp': await vscode.env.openExternal(vscode.Uri.parse(GIT_URL)); break;
          case 'reviewDiff': await openReviewDiff(message.id, message.scope); break;
          case 'reviewDiffFile': {
            // Only a file the review commented on, never a path from the view.
            const report = visibleReports(selectedRepository?.id).find(entry => entry.id === message.id);
            const files = new Set((report?.results?.[0]?.comments || []).map(comment => ['/COMMIT_MSG', 'COMMIT_MSG', 'COMMIT_MESSAGE'].includes(comment.file) ? '/COMMIT_MSG' : comment.file));
            if (typeof message.file === 'string' && files.has(message.file)) await openReviewDiff(message.id, 'commented', message.file);
            break;
          }
          case 'openReportChange': {
            const report = visibleReports(selectedRepository?.id).find(entry => entry.id === message.id);
            const state = report && reportGerrit(report);
            const number = state?.kind === 'gerrit' ? state.number : state?.link?.number;
            const project = report?.gerritPatch?.project || projectInfo?.project;
            if (number && project) await vscode.env.openExternal(vscode.Uri.parse(`${GERRIT_ORIGIN}/c/${project}/+/${number}`));
            break;
          }
          case 'diffScope':
            if (['commented', 'all'].includes(message.value)) { diffScope = message.value; await context.workspaceState.update('diffScope', diffScope); update(); }
            break;
          case 'gerritHelp': await vscode.env.openExternal(vscode.Uri.parse(GERRIT_URL)); break;
          case 'gerritConfig': await openGerritConfig(); break;
          case 'gerritCheck': await gerrit.refresh(gerritCwd()); break;
          case 'addGerritPatch': editable(); await gerritPatches.add(message.url); break;
          case 'patchesTab':
            if (PATCHES_TABS.includes(message.value)) {
              patchesTab = message.value; await context.workspaceState.update('patchesTab', patchesTab); update(); loadQueue();
            }
            break;
          case 'refreshQueue': refreshQueue(true); break;
          case 'queueFilters':
            if (Object.hasOwn(QUEUE_FILTERS, message.tab) && Array.isArray(message.hidden) && message.hidden.every(key => QUEUE_FILTERS[message.tab].includes(key))) {
              queueFilters = queueFilterState({ ...queueFilters, [message.tab]: message.hidden });
              await context.workspaceState.update('queueFilters', queueFilters); update();
            }
            break;
          case 'queueAuthors': {
            // The project can have changed since the click.
            const project = projectInfo?.project;
            if (!project || message.project !== project || !Object.hasOwn(QUEUE_FILTERS, message.tab) || !Array.isArray(message.authors)) break;
            const next = { ...queueAuthors, [project]: { ...chosenAuthors(queueAuthors, project), [message.tab]: message.authors } };
            queueAuthors = { ...next, [project]: chosenAuthors(next, project) };
            await context.workspaceState.update('queueAuthors', queueAuthors); update();
            break;
          }
          case 'queueSelect': {
            const item = queueItems().find(entry => entry.number === message.number);
            if (!item || typeof message.checked !== 'boolean') break;
            // Resend state so a checkbox clicked during a review shows the kept selection.
            if (starting || activeRun()) { update(); break; }
            if (!message.checked) { await gerritPatches.remove(item.number); break; }
            if (message.ps !== item.ps) { update(); throw new Error(t('Change #{number} has PS {ps} now. Select it again to review it.', { number: item.number, ps: item.ps })); }
            if (registry.find(projectInfo.project, item.number, item.ps)) { update(); throw new Error(t('PS {ps} of change #{number} already has a published AI review. A patchset gets one AI review.', { ps: item.ps, number: item.number })); }
            await gerritPatches.addChange(item.number, item.ps);
            break;
          }
          case 'sendBuild': await sendBuild(message); break;
          case 'openCommitChange': {
            const commit = message.repository === selectedRepository?.id ? shown().find(entry => entry.sha === message.sha) : undefined;
            const link = commit && linkOf(commit);
            if (link?.number) await vscode.env.openExternal(vscode.Uri.parse(`${GERRIT_ORIGIN}/c/${projectInfo.project}/+/${link.number}`));
            break;
          }
          case 'openChange': {
            const item = queueItems().find(entry => entry.number === message.number);
            if (item && projectInfo?.project) await vscode.env.openExternal(vscode.Uri.parse(`${GERRIT_ORIGIN}/c/${projectInfo.project}/+/${item.number}`));
            break;
          }
          case 'openAiReview': await openAiReview(message.number); break;
          case 'openUtilities': await setSection('settings', false, 'utilities'); break;
          case 'openSettings': if (SETTINGS_TABS.includes(message.tab)) await setSection('settings', false, message.tab); break;
          // Automatic clears the setting, so that a new VS Code language applies.
          case 'language':
            if (message.value === 'auto' || LANGUAGE_IDS.includes(message.value)) {
              await config().update('language', message.value === 'auto' ? undefined : message.value, vscode.ConfigurationTarget.Global);
            }
            break;
          // From a Gerrit problem shown in Gerrit patches: Utilities, checking the login now.
          case 'checkGerrit': await setSection('settings', false, 'utilities'); void gerrit.refresh(gerritCwd()); break;
          case 'patchesLayout':
            if (LAYOUTS.includes(message.value)) { await config().update('gerritPatchesLayout', message.value, vscode.ConfigurationTarget.Global); update(); }
            break;
          case 'dashboardHelp': case 'dashboardDownload': await vscode.env.openExternal(vscode.Uri.parse(DASHBOARD_URL)); break;
          case 'removeGerritPatch': editable(); await gerritPatches.remove(message.number); break;
          case 'gerritBotName': {
            const name = botName(message.value);
            await config().update('gerritBotName', name, vscode.ConfigurationTarget.Global);
            notice = ''; update(); break;
          }
          case 'gerritSignatureDetails':
            if (typeof message.value === 'boolean') {
              await config().update('gerritSignatureDetails', message.value, vscode.ConfigurationTarget.Global);
              notice = ''; update();
            }
            break;
          case 'authenticate': await authenticate(message.agent, message.action); break;
          case 'claudeAccount': await claudeAccount(message.action, message.id, message.name); break;
          case 'agentHelp': if (Object.hasOwn(AGENTS, message.agent)) await vscode.env.openExternal(vscode.Uri.parse(AGENTS[message.agent].url)); break;
          case 'connections': void connections.refreshAll(true); void refreshAccounts(true); void checkLreview(true); void checkGit(true); void checkDashboard(true); void gerrit.refresh(gerritCwd()); refreshMcp(true); break;
          case 'commitLimit': {
            if (!Number.isInteger(message.value) || message.value < 1 || message.value > 200) {
              throw new Error(t('Commits to display must be a whole number from 1 to 200.'));
            }
            await saveSetting('commitLimit', message.value);
            notice = '';
            await refresh();
            break;
          }
          case 'lensPlan':
            if (!LENS_PLANS.includes(message.value)) break;
            if (lreviewStatus.lensPlan === false) throw new Error(t('This lreview always runs five lens reviewers. Update it to choose.'));
            await saveSetting('lensPlan', message.value);
            notice = ''; update();
            break;
          case 'conflictReport':
            if (typeof message.value !== 'boolean') break;
            if (message.value && agentStatus('claude') !== 'connected') throw new Error(t('Claude Code is not connected.'));
            await saveSetting('conflictReport', message.value);
            notice = ''; update();
            break;
          case 'lenses':
            if (!activeRun() && !starting && mode === 'full' && typeof message.value === 'boolean') {
              lenses = message.value;
              await context.workspaceState.update('lenses', lenses); update();
            }
            break;
          case 'mode': if (['full', 'light'].includes(message.value)) {
            mode = message.value;
            await context.workspaceState.update('mode', mode); update();
          } break;
          case 'effort': if (message.value === '' || model?.efforts.includes(message.value)) { effort = message.value; await context.workspaceState.update(choiceKey('effort'), effort); update(); } break;
          case 'history': if (visibleReports(selectedRepository?.id).some(r => r.id === message.id && !r.gerritPatch)) { selectedRun = message.id; historyTab = 'local'; update(); } break;
          case 'gerritHistory': if (visibleReports(selectedRepository?.id).some(r => r.id === message.id && r.gerritPatch)) { selectedGerritRun = message.id; historyTab = 'gerrit'; update(); } break;
          case 'historyTab': if (['local', 'gerrit'].includes(message.value)) { historyTab = message.value; update(); } break;
          case 'settingsTab':
            if (SETTINGS_TABS.includes(message.value)) { settingsTab = message.value; await context.workspaceState.update('settingsTab', settingsTab); update(); refreshLimits(); }
            break;
          case 'finding': {
            if (!Number.isInteger(message.resultIndex) || !Number.isInteger(message.commentIndex)) throw new Error(t('Invalid finding.'));
            const finding = await service.finding(message.id, message.resultIndex, message.commentIndex);
            await showSnapshot(`${finding.sha.slice(0, 10)}/${finding.file.replace(/^\//, '')}`, finding.content, finding.line);
            break;
          }
        }
      })));
    },
  }));
  service.on('log', ({ id, text }) => { if (id === logRun) output.append(text); });
  service.on('report', (id, key) => {
    const run = service.runs.get(id);
    const report = patchReports(run).find(entry => entry.reportSha === key);
    if (report) reportAvailability.set(report.id, !!report.results[0]?.markdown);
  });
  service.on('changed', id => {
    const changed = service.runs.get(id);
    if (statistics.record(changed)) {
      if (finished(changed)) void saveStatistics().catch(error);
      else if (!statisticsTimer) statisticsTimer = setTimeout(() => { void saveStatistics().catch(error); }, 5000);
    }
    seedLimits(changed);
    if (changed.status === 'running' && latestActiveId !== id) {
      reviewError = false; notice = '';
      latestActiveId = id; currentReview = id; void context.workspaceState.update('currentReview', id); setStatsCleared(false); draftKey = draft();
      // The batch Review showed before is no longer protected from clean-up.
      void sweepHistory();
      if (changed.repository === selectedRepository?.id) {
        showReview(changed);
      }
    }
    clearTimeout(timer); timer = setTimeout(update, 100);
  });
  const onFinished = guarded(async (id, generation) => {
    const run = service.runs.get(id);
    reviewError = false; notice = '';
    // Only what this review took from the panel. The review of an agent took
    // nothing: what the user prepares meanwhile stays.
    if (run.source === 'panel') {
      const done = new Set(run.commits), key = `selected:${run.repository}`, here = run.repository === selectedRepository?.id;
      const left = (here ? [...selected] : context.workspaceState.get(key, [])).filter(sha => !done.has(sha));
      if (here) selected = new Set(left);
      gerritPatches.take(run.gerritPatches || []);
      draftKey = draft();
      await context.workspaceState.update(key, left);
    }
    // Finished, unpublished Gerrit reviews become visible to other windows.
    if (run.gerritPatches?.length) await registry.record(run).catch(error => output.appendLine(`Published reviews: ${error.message}`));
    const automatic = autoOpenReports;
    if (automatic) openingReports.add(id);
    try {
      await indexReports(run);
      await updateBranchMembers().catch(e => output.appendLine(`Reports & History: ${e.message}`));
      // A report that does not open is still published.
      if (automatic) await openReports(id, false).catch(error);
    } finally { openingReports.delete(id); update(); }
    await publishFinished(run, generation);
  });
  // Snapshot before even the microtask in guarded(). Disabling publication
  // revokes all waiting sends, including when it is turned back on later.
  service.on('finished', id => onFinished(id, autoPublish ? publishGeneration : undefined));
  const gitApi = (await vscode.extensions.getExtension('vscode.git').activate()).getAPI(1);
  const repoSubscriptions = new Map();
  const watchRepositories = () => {
    for (const [repo, disposable] of repoSubscriptions) if (!gitApi.repositories.includes(repo)) { disposable.dispose(); repoSubscriptions.delete(repo); }
    for (const repo of gitApi.repositories) if (!repoSubscriptions.has(repo)) {
      const headIdentity = () => JSON.stringify([repo.state.HEAD?.commit, repo.state.HEAD?.name, repo.state.HEAD?.type]);
      let head = headIdentity();
      repoSubscriptions.set(repo, repo.state.onDidChange(() => {
        if (headIdentity() !== head) { head = headIdentity(); void guarded(refresh)(); }
      }));
    }
    return guarded(refresh)();
  };
  context.subscriptions.push(gitApi.onDidOpenRepository(watchRepositories), gitApi.onDidCloseRepository(watchRepositories),
    vscode.workspace.onDidChangeWorkspaceFolders(watchRepositories),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('lustreReview')) {
        // Another language: the page is written again in it, and the messages
        // kept from earlier checks are read again.
        if (event.affectsConfiguration('lustreReview.language') && l10n.resolveLanguage(languageSetting(), vscode.env.language) !== translation.language) {
          translation = l10n.use(l10n.resolveLanguage(languageSetting(), vscode.env.language));
          mcpMessages.clear(); notice = '';
          if (view) view.webview.html = reviewHtml(view.webview, vscode, context.extensionUri, translation, languageInfo());
          void gerrit.refresh(gerritCwd()); refreshMcp(true);
          for (const run of service.runs.values()) if (finished(run) && !hiddenHistory.has(run.id)) void indexReports(run);
        }
        service.modelCache.clear();
        if (event.affectsConfiguration('lustreReview.lreviewPath')) void checkLreview(true);
        if (['codexPath', 'claudePath', 'auggiePath'].some(key => event.affectsConfiguration(`lustreReview.${key}`))) {
          connections.invalidate(); void connections.refreshAll();
          accountLimits.invalidate(); refreshLimits();
        }
        if (event.affectsConfiguration('lustreReview.mode')) mode = config().get('mode');
        void guarded(refresh)();
      }
    }), { dispose: () => { for (const d of repoSubscriptions.values()) d.dispose(); clearTimeout(timer); } });
  await watchRepositories();
  context.subscriptions.push(vscode.window.onDidChangeWindowState(event => {
    if (event.focused) { void connections.refreshAll(true); void refreshAccounts(true); void checkLreview(true); void checkGit(true); void checkDashboard(true); refreshMcp(true); }
  }), vscode.window.onDidCloseTerminal(terminal => {
    for (const [target, pending] of loginTerminals) if (pending === terminal) {
      loginTerminals.delete(target); service.modelCache.delete(target);
      accountLimits.invalidate(); void connections.refresh(target, true);
    }
    for (const [id, pending] of accountTerminals) if (pending === terminal) { accountTerminals.delete(id); void refreshAccounts(true).then(update); }
  }));
  void connections.refreshAll(); void checkLreview(); void checkGit(); void gerrit.refresh(gerritCwd());
  void guarded(warnDamaged)();
  const authTimer = setInterval(() => {
    if (disposed) return;
    for (const target of loginTerminals.keys()) {
      void connections.refresh(target, true).then(() => {
        if (connections.get(target).status === 'connected') {
          loginTerminals.delete(target); service.modelCache.delete(target);
          accountLimits.invalidate(); refreshLimits();
        }
      });
    }
    for (const id of accountTerminals.keys()) {
      void claudeAccounts.refresh(id, true).then(() => {
        const signedIn = claudeAccounts.all().some(entry => entry.id === id && entry.status === 'connected');
        if (signedIn && accountTerminals.delete(id)) void refreshAccounts(true).then(update);
      });
    }
    if (view && view.visible !== false && section === 'settings') { void connections.refreshAll(); void refreshAccounts(); void checkLreview(); void checkGit(); refreshMcp(); }
  }, 3000);
  // Only while Review or the Accounts tab is visible, at most once a minute per account.
  limitsTimer = setInterval(refreshLimits, 60000);
  const globalStatisticsTimer = setInterval(() => {
    if (disposed) return;
    void statistics.sync().then(update).catch(e => output.appendLine(`Usage statistics: ${e.message}`));
    void registry.refresh().then(async changed => { if (!changed) return; await publication.sync(); update(); await guarded(warnDamaged)(); }).catch(() => {});
    void queue.reload().then(changed => { if (changed) queueChanged(); }).catch(() => {});
    void links.reload().then(changed => { if (changed) update(); }).catch(() => {});
  }, 5000);
  // Every five minutes, by whichever window of the project gets there first:
  // the review lists of a project already loaded, and the commit links. The
  // interval varies a little per window so that windows do not line up.
  let autoAttempt = 0;
  const autoTimer = setInterval(() => {
    if (disposed) return;
    void checkHistory().then(sweepHistory);
    if (!projectInfo?.project || !selectedRepository) return;
    checkLinks();
    const data = queue.get(projectInfo.project);
    if (dashboardStatus.status !== 'installed') { void checkDashboard(); return; }
    if (!data.loaded || data.refreshing || Date.now() - Date.parse(data.refreshedAt) < AUTO_REFRESH || Date.now() - autoAttempt < AUTO_REFRESH) return;
    autoAttempt = Date.now();
    void queue.refresh(projectInfo.project, selectedRepository.path, { auto: true });
  }, 60000 + Math.floor(Math.random() * 15000));
  // The service stops first: an agent's request to start a review keeps the
  // bridge from closing until it is answered.
  shutdown = async () => {
    disposed = true;
    ++refreshSequence;
    clearTimeout(timer);
    clearInterval(limitsTimer);
    clearInterval(authTimer);
    clearInterval(globalStatisticsTimer);
    clearInterval(autoTimer);
    for (const check of mcpChecks.values()) check.controller.abort();
    gerrit.dispose();
    gerritPatches.dispose();
    const queueStopped = queue.dispose();
    connections.dispose();
    claudeAccounts.dispose();
    accountLimits.dispose();
    const stopped = service.dispose();
    await bridge.dispose();
    await discarding?.catch(() => {});
    await Promise.all([stopped, queueStopped, buildTask?.catch(() => {})]);
    await saveStatistics();
    await removeWorkFolder();
  };
  return { listRepositories: () => service.repositories, listModels: agent => service.models(false, agent),
    startReview: input => service.start(input), getReview: id => service.get(id) };
}

async function deactivate() { if (shutdown) await shutdown(); }
module.exports = { activate, deactivate };
