'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

// A run is saved as one run.json. Findings can make it larger than what is read
// at once, so in a large one each result keeps them in a file of its own under
// results/, named by its content. What only lists runs, such as the usage
// statistics of all workspaces, reads run.json alone.
const LIMIT = 16 * 1024 * 1024;
const SPLIT = LIMIT / 2;
// The findings of one result come from a report of at most LIMIT, and take a
// little more here.
const PART_LIMIT = 2 * LIMIT;
// Earlier versions wrote any size and could not read it back above LIMIT. Such
// a file is read whole once, to be saved in parts.
const EARLIER_LIMIT = 4 * LIMIT;
const BULKY = ['message', 'comments', 'conflicts', 'conflictReport', 'diagnostic'];
const PART = /^[a-f0-9]{64}$/;

// Everything to write, taken now: the run goes on changing.
function packRun(run) {
  const data = JSON.stringify(run, null, 2), parts = new Map();
  if (Buffer.byteLength(data) <= SPLIT) return { data, parts };
  const results = (run.results || []).map(result => {
    const small = { ...result }, bulky = {};
    for (const field of BULKY) if (field in result) { bulky[field] = result[field]; delete small[field]; }
    const text = JSON.stringify(bulky), part = crypto.createHash('sha256').update(text).digest('hex');
    parts.set(part, text);
    return { ...small, part };
  });
  return { data: JSON.stringify({ ...run, results }, null, 2), parts };
}

async function replace(file, text) {
  await fs.writeFile(file + '.tmp', text, { mode: 0o600 });
  await fs.rename(file + '.tmp', file);
}

// The parts come before the run.json that names them, and those of the one
// before go after it, so at any moment the saved run is whole.
async function saveRun(directory, { data, parts }) {
  const folder = path.join(directory, 'results');
  if (parts.size) await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  for (const [part, text] of parts) {
    const file = path.join(folder, `${part}.json`), size = Buffer.byteLength(text);
    if (!await fs.stat(file).then(stat => stat.size === size, () => false)) await replace(file, text);
  }
  await replace(path.join(directory, 'run.json'), data);
  for (const name of await fs.readdir(folder).catch(() => [])) {
    if (!parts.has(path.basename(name, '.json'))) await fs.unlink(path.join(folder, name)).catch(() => {});
  }
}

async function readPart(directory, part) {
  if (typeof part !== 'string' || !PART.test(part)) throw new Error('Invalid part of a review.');
  const file = path.join(directory, 'results', `${part}.json`), stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > PART_LIMIT) throw new Error('Invalid part of a review.');
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

// lost: the results whose findings are gone. earlier: a file to save anew.
async function loadRun(directory) {
  const file = path.join(directory, 'run.json'), { size } = await fs.stat(file);
  if (size > EARLIER_LIMIT) throw Object.assign(new Error('The saved review is too large.'), { tooLarge: file });
  const run = JSON.parse(await fs.readFile(file, 'utf8')), lost = [];
  for (const result of Array.isArray(run?.results) ? run.results : []) {
    if (!result || !Object.hasOwn(result, 'part')) continue;
    const { part } = result;
    delete result.part;
    try {
      const saved = await readPart(directory, part);
      for (const field of BULKY) if (saved[field] !== undefined) result[field] = saved[field];
    } catch { lost.push(result); Object.assign(result, { message: '', comments: [] }); }
  }
  return { run, lost, earlier: size > LIMIT };
}

module.exports = { packRun, saveRun, loadRun, LIMIT, SPLIT, EARLIER_LIMIT };
