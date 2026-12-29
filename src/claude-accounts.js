'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { AGENTS, connectionStatus, execute } = require('./auth');
const { AccountLimits } = require('./limits');
const { t } = require('./l10n');

const NAME_LENGTH = 40;
const ID = /^[0-9a-f]{16}$/;
// Variables of the user that Claude Code reads. They can replace the sign-in
// of a folder (a key, a token, another provider), send it to another server or
// point to the Keychain entry of another account, so an added account gets none.
const FAMILY = /^(?:ANTHROPIC_|CLAUDE)/i;
// Those known to do so, taken away by name in the launcher too. The others must
// stay there: lreview sets some of its own for each session.
const OVERRIDES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_UNIX_SOCKET',
  'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_GATEWAY', 'CLAUDE_CODE_USE_MANTLE', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_SECURESTORAGE_CONFIG_DIR'];

const cleanName = value => typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim() : '';

// What the status says besides signed in or out: the plan, and whose sign-in
// it is. The person and the organization are kept only as a hash, only in
// memory, to notice the same account signed in twice.
function details(result) {
  try {
    const status = JSON.parse(result.stdout);
    if (status.loggedIn !== true) return {};
    const owner = [status.email, status.orgId].filter(value => typeof value === 'string' && value);
    return { plan: /^[a-z][a-z _-]{1,19}$/i.test(status.subscriptionType) ? status.subscriptionType : undefined,
      owner: owner.length ? crypto.createHash('sha256').update(owner.join('\n')).digest('hex') : undefined };
  } catch { return {}; }
}

// Further Claude Code sign-ins beside the main one, which stays where Claude
// Code keeps it and is shared with its other apps. Each has a folder:
//   <id>/account.json   the name the user gave it, nothing else
//   <id>/config         the CLAUDE_CONFIG_DIR of this account
// Claude Code keeps the credentials itself: on macOS in a Keychain entry named
// after the folder, elsewhere in a private file inside it. They are never read
// here. The folders are the list, so all windows show the same accounts.
class ClaudeAccounts {
  constructor({ root, find, readLimits, changed, signedOut = () => {}, run = execute, interval = 30000 }) {
    this.root = root; this.find = find; this.changed = changed; this.run = run; this.interval = interval;
    this.entries = new Map(); this.pending = new Map(); this.readers = {}; this.disposed = false;
    this.controller = new AbortController();
    this.readLimits = readLimits; this.signedOut = signedOut;
    this.limits = new AccountLimits(this.readers, () => { if (!this.disposed) this.changed(); });
  }
  configDirectory(id) { return path.join(this.root, id, 'config'); }
  // For a process: the folder of the account, and nothing that overrides it.
  environment(id) {
    return { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !FAMILY.test(name))), CLAUDE_CONFIG_DIR: this.configDirectory(id) };
  }
  // As changes to variables that are not ours, for the launcher of a review;
  // null removes one.
  launcherEnvironment(id) {
    return { ...Object.fromEntries(OVERRIDES.map(name => [name, null])), CLAUDE_CONFIG_DIR: this.configDirectory(id) };
  }
  // The same for a VS Code terminal.
  terminalEnvironment(id) {
    return { ...Object.fromEntries(Object.keys(process.env).filter(name => FAMILY.test(name)).map(name => [name, null])), ...this.launcherEnvironment(id) };
  }
  has(id) { return typeof id === 'string' && this.entries.has(id); }
  // An account removed here or in another window has the status 'removed'.
  get(id) { const entry = this.entries.get(id); return entry ? { id, name: entry.name, status: entry.status } : { id, status: 'removed' }; }
  all() {
    const entries = [...this.entries.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    return entries.map(({ id, name, status, plan, owner }) => {
      const twin = owner && status === 'connected' ? entries.find(entry => entry.id !== id && entry.owner === owner && entry.status === 'connected') : undefined;
      return { id, name, status, plan, limits: status === 'connected' ? this.limits.get(id) : undefined,
        sameAsMain: !!owner && status === 'connected' && owner === this.mainOwner, sameAs: twin?.name };
    });
  }
  async load() {
    const names = await fs.readdir(this.root).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    const found = new Map();
    await Promise.all(names.filter(id => ID.test(id)).map(async id => {
      try {
        const saved = JSON.parse(await fs.readFile(path.join(this.root, id, 'account.json'), 'utf8'));
        const name = cleanName(saved.name);
        if (name) found.set(id, { name, createdAt: typeof saved.createdAt === 'string' ? saved.createdAt : '' });
      } catch { /* Being added or removed by another window. */ }
    }));
    if (this.disposed) return;
    for (const id of this.entries.keys()) if (!found.has(id)) this.forget(id);
    for (const [id, saved] of found) {
      this.readers[id] ||= async options => this.readLimits(await this.find(), { ...options, env: this.environment(id) });
      this.entries.set(id, { status: 'checking', ...this.entries.get(id), id, ...saved });
    }
  }
  forget(id) { this.entries.delete(id); delete this.readers[id]; this.left(id); }
  // Limits and models belong to whoever was signed in.
  left(id) { this.limits.invalidate(id); this.signedOut(id); }
  async add(value) {
    const name = cleanName(value);
    if (!name) throw new Error(t('Enter a name for the account.'));
    if (name.length > NAME_LENGTH) throw new Error(t('Use at most {n} characters for the account name.', { n: NAME_LENGTH }));
    await this.load();
    if ([t('Main'), ...[...this.entries.values()].map(entry => entry.name)].some(used => used.toLowerCase() === name.toLowerCase())) throw new Error(t('There is already an account named {name}.', { name }));
    const id = crypto.randomBytes(8).toString('hex');
    await fs.mkdir(this.configDirectory(id), { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(this.root, id, 'account.json'), JSON.stringify({ name, createdAt: new Date().toISOString() }), { mode: 0o600, flag: 'wx' });
    await this.load(); await this.refresh(id, true);
    return id;
  }
  async status(id) {
    const result = await this.run(await this.find(), AGENTS.claude.status, { signal: this.controller.signal, ...(id ? { env: this.environment(id) } : {}) });
    return { status: connectionStatus('claude', result), ...details(result) };
  }
  refresh(id, force = false) {
    const entry = this.entries.get(id);
    if (this.disposed || !entry) return Promise.resolve();
    if (this.pending.has(id)) return this.pending.get(id);
    if (!force && entry.checkedAt && Date.now() - entry.checkedAt < this.interval) return Promise.resolve();
    const pending = (async () => {
      let next;
      try { next = await this.status(id); } catch { next = { status: 'missing' }; }
      const current = this.entries.get(id);
      if (this.disposed || !current) return;
      this.entries.set(id, { ...current, plan: undefined, owner: undefined, ...next, checkedAt: Date.now() });
      if (current.status === 'connected' && (next.status !== 'connected' || next.owner !== current.owner)) this.left(id);
      this.changed();
    })().finally(() => this.pending.delete(id));
    this.pending.set(id, pending);
    return pending;
  }
  // The status now, for a review about to start. Another window may have
  // removed the account; asking Claude Code would then create its folder again.
  async check(id) {
    await this.load(); await this.refresh(id, true);
    return this.get(id).status;
  }
  // details: also the limits of all accounts and whether one is the main one,
  // for the list under Accounts.
  async refreshAll(force = false, details = true) {
    const before = JSON.stringify(this.all());
    await this.load();
    await Promise.all([...this.entries.keys()].map(id => this.refresh(id, force)));
    const connected = [...this.entries.values()].filter(entry => entry.status === 'connected');
    // The main sign-in matters only for telling it from the connected ones.
    if (details && connected.length && (force || !this.mainCheckedAt || Date.now() - this.mainCheckedAt >= this.interval)) {
      this.mainCheckedAt = Date.now();
      this.mainOwner = (await this.status().catch(() => ({}))).owner;
    }
    if (this.disposed) return;
    if (details) for (const entry of connected) void this.limits.refresh(entry.id);
    if (JSON.stringify(this.all()) !== before) this.changed();
  }
  async loginCommand(id) {
    return { binary: await this.find(), args: AGENTS.claude.login, env: this.terminalEnvironment(id) };
  }
  async logout(id) {
    await this.run(await this.find(), AGENTS.claude.logout, { env: this.environment(id) });
    // A check already under way may have asked before the sign-out.
    await this.pending.get(id); await this.refresh(id, true);
    // What counts is the state: signing out an account that never signed in is fine.
    if (this.entries.get(id)?.status !== 'disconnected') {
      throw new Error(t('{agent} could not sign out. Check the client installation and try again.', { agent: AGENTS.claude.name }));
    }
  }
  // Sign out first: the Keychain entry is found by the folder, so without the
  // folder nothing could remove it. A failed sign-out keeps the account.
  async remove(id) {
    if (!this.has(id) || !ID.test(id)) throw new Error('Unknown account.');
    await this.logout(id);
    await fs.rm(path.join(this.root, id), { recursive: true, force: true });
    this.forget(id); this.changed();
  }
  dispose() { this.disposed = true; this.controller.abort(); this.limits.dispose(); }
}

module.exports = { ClaudeAccounts, NAME_LENGTH };
