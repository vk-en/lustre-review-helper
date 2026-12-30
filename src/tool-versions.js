'use strict';

const { cliVersion, toolVersion } = require('./prerequisites');
const { t } = require('./l10n');

// What to do about a tool the extension does not work with; undefined: nothing.
function versionProblem(tool, { status, version, minimum, maximum }) {
  if (status === 'outdated') return t('Update {tool} to {version} or newer.', { tool, version: minimum });
  if (status === 'newer') return t('{tool} {version} is newer than this extension supports. Update the extension, or install {tool} {maximum} or older.', { tool, version, maximum });
  return undefined;
}

// The versions of lreview, gerrit-cli and gerrit-dashboard. Every call to one of
// them is checked, and the tool itself is asked now and then only: starting it
// takes a quarter of a second.
class ToolVersions {
  constructor({ version = cliVersion, interval = 30000, now = Date.now } = {}) {
    Object.assign(this, { version, interval, now }); this.known = new Map();
  }
  // fresh: for the cards in AI Settings, which look for an update.
  read(binary, fresh = false) {
    const entry = this.known.get(binary);
    if (entry && !fresh && this.now() - entry.at < this.interval) return entry.version;
    const version = this.version(binary);
    this.known.set(binary, { at: this.now(), version });
    return version;
  }
  // The program, if the extension works with its version. The error says what to do.
  async usable(tool, binary) {
    const problem = versionProblem(tool, toolVersion(await this.read(binary)));
    if (problem) throw Object.assign(new Error(problem), { code: 'version' });
    return binary;
  }
}

module.exports = { versionProblem, ToolVersions };
