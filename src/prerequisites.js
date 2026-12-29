'use strict';
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');

function cliVersion(binary, { timeout = 5000, signal } = {}) {
  return new Promise(resolve => {
    execFile(binary, ['--version'], { timeout, signal, killSignal: 'SIGKILL', maxBuffer: 16384,
      env: { ...process.env, NO_COLOR: '1', AUGMENT_DISABLE_AUTO_UPDATE: '1' } }, (error, stdout) => {
      // Auggie 1.x prints its commit and build date after the version line.
      const firstLine = stdout.trim().split(/\r?\n/, 1)[0];
      const version = !error && firstLine.match(/^(?:(?:lreview|gerrit(?:-cli)?|gc|codex(?:-cli)?|claude(?: code)?|auggie)(?:,?\s+version)?\s+)?v?(\d+\.\d+\.\d+(?:[-+][\w.-]+|_g[a-f0-9]{7,40})?)(?:\s+\([^\r\n]*\))?$/i)?.[1];
      resolve(version || undefined);
    });
  });
}

// The extension calls `git rev-parse --end-of-options`, added in Git 2.24;
// review diffs and lreview worktrees need nothing newer.
const GIT_MINIMUM = '2.24';
const GIT_URL = 'https://git-scm.com/downloads';
// lreview's package version, not the toolkit's release tag: v1.0.1 holds lreview 0.2.71.
const LREVIEW_MINIMUM = '0.7.1';
// During development a full commit can pin an unreleased CLI. The release
// script requires a published toolkit tag containing a compatible lreview.
const LREVIEW_RELEASE = '628c1df4b1cb54a08b139f2ccb12176ba7c1d250';
const LREVIEW_URL = `https://github.com/lustre-tools/llm_code_and_review_tools/${LREVIEW_RELEASE.startsWith('v') ? 'releases/tag' : 'tree'}/${LREVIEW_RELEASE}`;
const atLeast = (version, minimum) => {
  // A checkout adds its commit: 0.7.1_g628c1df.
  const [a, b] = [version, minimum].map(value => value.match(/^[\d.]+/)[0].split('.').map(Number));
  for (let i = 0; i < b.length; i++) if ((a[i] || 0) !== b[i]) return (a[i] || 0) > b[i];
  return true;
};

function gitVersion({ binary = 'git', timeout = 5000 } = {}) {
  return new Promise(resolve => execFile(binary, ['--version'], { timeout, killSignal: 'SIGKILL', maxBuffer: 16384 },
    (error, stdout) => resolve(!error && String(stdout).trim().match(/^git version (\d+\.\d+(?:\.\d+)?)/)?.[1] || undefined)));
}

// Whether this lreview lets you choose the number of lens reviewers. Its version
// does not always tell: the option came right after 0.7.0, and a shallow clone or
// a copy without Git history still calls itself 0.7.0. undefined: the help could
// not be read.
function lensPlanOption(binary, { timeout = 5000 } = {}) {
  return new Promise(resolve => execFile(binary, ['run', '--help'], { timeout, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
    env: { ...process.env, NO_COLOR: '1' } }, (error, stdout) => resolve(error ? undefined : /--lens-plan\b/.test(stdout))));
}

// A version that cannot be read is not known to be old, so it blocks nothing.
async function lreviewStatus(binary, { version = cliVersion, lensPlan = lensPlanOption } = {}) {
  const [found, plan] = await Promise.all([version(binary), lensPlan(binary)]);
  const current = !found || atLeast(found, LREVIEW_MINIMUM);
  return { status: current ? 'installed' : 'outdated', installed: current, version: found, minimum: LREVIEW_MINIMUM, path: binary,
    ...(plan === undefined ? {} : { lensPlan: plan }) };
}

// Git runs from PATH, as for every other Git call in the extension and lreview.
async function gitStatus({ version = gitVersion, pathEnv = process.env.PATH } = {}) {
  const found = await version();
  let location;
  for (const directory of (pathEnv || '').split(path.delimiter).filter(Boolean)) {
    try { await fs.access(path.join(directory, 'git'), fs.constants.X_OK); location = path.join(directory, 'git'); break; } catch { /* next */ }
  }
  if (!found) return { status: 'missing', installed: false, minimum: GIT_MINIMUM, path: location };
  const current = atLeast(found, GIT_MINIMUM);
  return { status: current ? 'installed' : 'outdated', installed: current, version: found, minimum: GIT_MINIMUM, path: location };
}

module.exports = { lreviewStatus, lensPlanOption, cliVersion, gitVersion, gitStatus, GIT_MINIMUM, GIT_URL, LREVIEW_MINIMUM, LREVIEW_RELEASE, LREVIEW_URL, atLeast };
