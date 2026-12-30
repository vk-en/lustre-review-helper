'use strict';

// The release of lreview the extension links to, LREVIEW_RELEASE in
// src/prerequisites.js, is the newest one when the extension is released. A
// later one may need a later extension, so the link never follows it. The
// README and the reference install the same one.
//
//   node scripts/lreview-release.js [vX.Y.Z] [--check]
//
// writes the newest release, or the given one, into these files. --check only
// says what would change, and fails if something would. scripts/release.js
// does this for every version of the extension.
const fs = require('node:fs');
const path = require('node:path');
const { LREVIEW_RELEASE, TOOLS_MINIMUM, TOOLS_MAXIMUM, toolVersion } = require('../src/prerequisites');

const API = 'https://api.github.com/repos/lustre-tools/llm_code_and_review_tools/releases';
const TAG = /^v\d+\.\d+\.\d+$/;
const PIN = /^const LREVIEW_RELEASE = '[^']*';$/m;

async function readJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}.`);
  return response.json();
}

// The tag of the toolkit is not the version of lreview: v1.0.1 holds 0.2.71.
// versions.json of the release tells which one is in it, and the same of the
// Gerrit tools, which the extension needs in the same versions.
async function findRelease(tag, read = readJson) {
  if (tag !== undefined && !TAG.test(tag)) throw new Error(`Not a release of lreview: ${tag}`);
  const release = await read(`${API}/${tag ? `tags/${tag}` : 'latest'}`);
  if (!TAG.test(release?.tag_name || '')) throw new Error('GitHub named no release of lreview.');
  const asset = release.assets?.find(entry => entry.name === 'versions.json');
  const tools = asset && (await read(asset.browser_download_url))?.tools, lreview = tools?.lreview;
  if (typeof lreview !== 'string' || !/^\d+\.\d+/.test(lreview)) throw new Error(`${release.tag_name} does not say which lreview it holds.`);
  for (const name of ['lreview', 'gerrit-cli', 'gerrit-dashboard']) {
    if (tools[name] !== undefined && !toolVersion(String(tools[name])).installed) throw new Error(`${release.tag_name} holds ${name} ${tools[name]}, but the extension needs ${TOOLS_MINIMUM} to ${TOOLS_MAXIMUM}.`);
  }
  return { tag: release.tag_name, lreview };
}

function pinRelease(source, tag) {
  if (!PIN.test(source)) throw new Error('src/prerequisites.js has no LREVIEW_RELEASE.');
  return source.replace(PIN, `const LREVIEW_RELEASE = '${tag}';`);
}

const GUIDES = ['README.md', 'docs/REFERENCE.md'];
function pinGuide(source, tag, before = LREVIEW_RELEASE) {
  if (!source.includes(`git checkout ${before}`)) throw new Error(`The guide does not install lreview ${before}.`);
  return source.replaceAll(before, tag);
}

async function main(args) {
  const check = args.includes('--check'), { tag, lreview } = await findRelease(args.find(arg => !arg.startsWith('--')));
  if (tag === LREVIEW_RELEASE) { console.log(`Links to lreview ${lreview} in ${tag}.`); return; }
  if (check) throw new Error(`Links to ${LREVIEW_RELEASE}, not ${tag} with lreview ${lreview}. To change it: node scripts/lreview-release.js ${tag}`);
  // All are read before the first is written, so an error changes none.
  const changed = [['src/prerequisites.js', pinRelease], ...GUIDES.map(name => [name, pinGuide])].map(([name, pin]) => {
    const file = path.resolve(__dirname, '..', name);
    return [file, pin(fs.readFileSync(file, 'utf8'), tag)];
  });
  if (args.includes('--preview')) {
    console.log(`Would link to lreview ${lreview} in ${tag}.`);
    return;
  }
  for (const [file, text] of changed) fs.writeFileSync(file, text);
  console.log(`Links to lreview ${lreview} in ${tag}, before ${LREVIEW_RELEASE}.`);
}

if (require.main === module) main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });

module.exports = { findRelease, pinRelease, pinGuide, GUIDES };
