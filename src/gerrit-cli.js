'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { t } = require('./l10n');

// How the extension runs gerrit-cli, and the tools that use its configuration:
// the connection check and every other call alike. The account and its server
// stay in that configuration; only the server is read here, before a call can
// send the credentials anywhere.
const ORIGIN = 'https://review.whamcloud.com';

// Match llm_tool_common.config.resolve_env_file: the first existing file wins.
async function configFile(cwd, env = process.env, home = os.homedir()) {
  if (env.GERRIT_CLI_ENV_FILE) return path.resolve(cwd, env.GERRIT_CLI_ENV_FILE);
  const standard = path.join(home, '.config', 'gerrit-cli', '.env');
  for (const file of [standard, '/etc/gerrit-cli/.env', '/shared/support_files/.env', path.join(cwd, '.env')]) {
    try { await fs.access(file); return file; } catch { /* First existing file wins. */ }
  }
  return standard;
}

// GERRIT_URL of the default credential set, as parse_env_file reads it: the
// keys before the first [name] or under [default], the first value of a key.
function configuredServer(text) {
  let named = false;
  for (const line of text.split(/\r\n|[\r\n]/).map(value => value.trim())) {
    const section = line.match(/^\[\s*([A-Za-z0-9._@+-]+)\s*\]$/);
    if (section) named = section[1].toLowerCase() !== 'default';
    const match = !named && line.match(/^GERRIT_URL\s*=\s*(.*)$/);
    if (match) return match[1].replace(/^(["'])(.*)\1$/, '$2');
  }
  return undefined;
}

const problem = message => Object.assign(new Error(message), { configuration: true });

// The environment of a call for a repository, in whatever folder it runs. A
// configured server is checked, never replaced: gerrit-cli sends the account to
// the server GERRIT_URL names, so another value would hand it to a stranger.
// Without one, gerrit-cli takes the account for this very server.
async function gerritEnvironment(cwd, { env = process.env, home } = {}) {
  const file = await configFile(cwd, env, home);
  const exists = await fs.stat(file).then(stat => stat.isFile(), () => false);
  const unreadable = () => problem(t('The Gerrit CLI configuration {file} cannot be read. Check the file and GERRIT_CLI_ENV_FILE.', { file }));
  if (!exists && env.GERRIT_CLI_ENV_FILE) throw unreadable();
  let server = env.GERRIT_URL;
  if (server === undefined && exists) server = configuredServer(await fs.readFile(file, 'utf8').catch(() => { throw unreadable(); }));
  if (server) {
    let url;
    try { url = new URL(server); } catch { /* Refused below. */ }
    if (!url?.host || url.username || url.password || !['http:', 'https:'].includes(url.protocol)) {
      throw problem(t('GERRIT_URL in the Gerrit CLI configuration is not a server address. Set it to {origin}.', { origin: ORIGIN }));
    }
    if (url.origin !== ORIGIN) {
      throw problem(t('Gerrit CLI is set up for {server}, and Lustre Review works only with {origin}. Change GERRIT_URL in the Gerrit CLI configuration.', { server: url.origin, origin: ORIGIN }));
    }
  }
  return { ...env, ...(server ? {} : { GERRIT_URL: ORIGIN }), ...(exists ? { GERRIT_CLI_ENV_FILE: file } : {}), NO_COLOR: '1' };
}

// cwd: the repository whose configuration counts. The call runs there too.
// Rejects with .configuration when the configured server is not ours, before
// anything is sent. Never forward the output of an error: it can contain credentials.
async function runGerrit(binary, args, cwd, { env: extra, ...options } = {}) {
  const env = { ...await gerritEnvironment(cwd), ...extra };
  return new Promise((resolve, reject) => {
    execFile(binary, args, { cwd, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024, ...options, env },
      (error, stdout) => error ? reject(Object.assign(error, { output: stdout })) : resolve(stdout));
  });
}

module.exports = { ORIGIN, configFile, configuredServer, gerritEnvironment, runGerrit };
