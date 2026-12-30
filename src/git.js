'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);

async function git(repo, args) {
  const { stdout } = await run('git', ['--no-pager', '-C', repo, ...args], {
    encoding: 'utf8', timeout: 15000, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  });
  return stdout;
}

async function repositoryRoot(directory) {
  return (await git(directory, ['rev-parse', '--show-toplevel'])).trim();
}

async function currentBranch(repo) {
  try { return (await git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).trim(); }
  catch (error) { if (error.code !== 1) throw error; }
  return `Detached HEAD · ${(await git(repo, ['rev-parse', '--short', 'HEAD'])).trim()}`;
}

async function resolveCommit(repo, ref) {
  if (typeof ref !== 'string' || !ref || ref.length > 256 || /[\x00-\x1f]/.test(ref) || ref.startsWith('-')) {
    throw new Error('Provide a commit SHA or a local Git reference such as HEAD.');
  }
  // Never pass git's own message on: an agent needs to know which ref is wrong.
  try { return (await git(repo, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])).trim(); }
  catch { throw new Error(`Unknown commit: ${ref}. Use a commit SHA, a branch or another local Git reference.`); }
}

async function listCommits(repo, limit = 30) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('Commit limit must be 1–200.');
  try { await resolveCommit(repo, 'HEAD'); } catch (error) {
    // Empty repositories have no HEAD, but a broken/non-repository path is an error.
    await repositoryRoot(repo);
    if (!(await git(repo, ['rev-parse', '--verify', '--quiet', 'HEAD']).catch(() => '')).trim()) return [];
    throw error;
  }
  // The Change-Id trailer finds a commit's change on Gerrit.
  const fields = (await git(repo, ['log', `-${limit}`, '-z',
    '--format=%H%x00%h%x00%an%x00%aI%x00%s%x00%(trailers:key=Change-Id,valueonly)', 'HEAD', '--'])).split('\0');
  const commits = [];
  for (let i = 0; i + 5 < fields.length; i += 6) {
    const [sha, shortSha, author, date, subject, trailers] = fields.slice(i, i + 6);
    const changeId = trailers.split('\n').map(value => value.trim()).find(value => /^I[0-9a-f]{40}$/.test(value));
    commits.push({ sha, shortSha, author, date, subject, ...(changeId ? { changeId } : {}) });
  }
  return commits;
}

function safeGitPath(file) {
  return typeof file === 'string' && file.length > 0 && !file.startsWith('/') &&
    !file.includes('\\') && !/[\x00-\x1f]/.test(file) && !file.split('/').includes('..');
}

async function readFileAtCommit(repo, sha, file) {
  if (!/^[a-f0-9]{40,64}$/.test(sha)) throw new Error('Invalid commit SHA.');
  if (file === '/COMMIT_MSG') return git(repo, ['show', '-s', '--format=%B', sha]);
  if (!safeGitPath(file)) throw new Error('Invalid file path in review.');
  return git(repo, ['show', `${sha}:${file}`]);
}

// The remote branch this work is based on: the configured upstream, or else
// the remote-tracking branch with the fewest commits of HEAD missing from it.
// Topic branches made for Gerrit often have no upstream at all.
async function branchBase(repo) {
  try {
    const upstream = (await git(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])).trim();
    if (upstream) return upstream;
  } catch { /* No upstream configured, or a detached HEAD. */ }
  const refs = (await git(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes'])).split('\n')
    .map(ref => ref.trim()).filter(ref => ref && !ref.endsWith('/HEAD') && !ref.startsWith('-')).slice(0, 300);
  const LIMIT = 2000;
  const counts = [];
  for (let index = 0; index < refs.length; index += 8) {
    counts.push(...await Promise.all(refs.slice(index, index + 8).map(async ref => ({ ref,
      ahead: Number((await git(repo, ['rev-list', '--count', `--max-count=${LIMIT}`, 'HEAD', '--not', ref, '--']).catch(() => String(LIMIT))).trim()) }))));
  }
  const best = counts.sort((a, b) => a.ahead - b.ahead || Number(b.ref.startsWith('origin/')) - Number(a.ref.startsWith('origin/')) || a.ref.localeCompare(b.ref))[0];
  return best && best.ahead < LIMIT ? best.ref : undefined;
}

const changeIds = output => output.split('\0').map(record => record.trim()).filter(Boolean);

// Commits of the list that already landed on the base branch: reachable from
// it, or carrying a Change-Id that landed there, since Gerrit may cherry-pick
// or rebase a change on submit. Compares with what the last fetch brought.
async function mergedCommits(repo, commits) {
  if (!commits.length) return { base: undefined, merged: new Set() };
  const base = await branchBase(repo).catch(() => undefined);
  if (!base) return { base: undefined, merged: new Set() };
  const pending = new Set((await git(repo, ['rev-list', `--max-count=${commits.length}`, 'HEAD', '--not', base, '--'])).split('\n').filter(Boolean));
  const merged = new Set(commits.filter(commit => !pending.has(commit.sha)).map(commit => commit.sha));
  const local = commits.filter(commit => pending.has(commit.sha));
  if (!local.length) return { base, merged };
  const ids = new Map();
  for (const record of changeIds(await git(repo, ['log', '-z', '--no-walk=unsorted', '--format=%H%x01%(trailers:key=Change-Id,valueonly)', ...local.map(commit => commit.sha), '--']))) {
    const [sha, value = ''] = record.split('\x01');
    const id = value.trim().split('\n')[0].trim();
    if (/^I[0-9a-f]{40}$/.test(id)) ids.set(sha.trim(), id);
  }
  if (!ids.size) return { base, merged };
  const fork = (await git(repo, ['merge-base', 'HEAD', base]).catch(() => '')).trim();
  const landed = new Set(changeIds(await git(repo, ['log', '-z', '--max-count=5000', '--format=%(trailers:key=Change-Id,valueonly)', fork ? `${fork}..${base}` : base, '--']))
    .flatMap(record => record.split('\n').map(id => id.trim())).filter(Boolean));
  for (const [sha, id] of ids) if (landed.has(id)) merged.add(sha);
  return { base, merged };
}

async function mainRemote(repo) {
  const remotes = (await git(repo, ['remote'])).split('\n').filter(Boolean);
  return remotes.includes('origin') ? 'origin' : remotes[0];
}

// The remote branches each commit can be meant for: those that hold the point
// where it joins the remote, by name without the remote. A topic branch made
// from origin/b_es6_0 gives b_es6_0, and any snapshot of it that has that point.
async function holdingBranches(repo, shas, { beforeCommit = false } = {}) {
  const found = new Map(), remote = await mainRemote(repo);
  if (!remote) return found;
  const root = `refs/remotes/${remote}/`, queue = [...new Set(shas)];
  const next = async () => {
    for (let sha = queue.shift(); sha; sha = queue.shift()) {
      try {
        const lines = (await git(repo, ['rev-list', '--boundary', '--max-count=2000', sha, '--not', `--remotes=${remote}`, '--'])).split('\n').filter(Boolean);
        // For cleanup, a pushed SHA tells where it is now, not which branch
        // the work started from. Keep other branches containing its parent
        // in consideration until an upstream or a saved target decides.
        let fork = lines.length ? lines.find(line => line.startsWith('-'))?.slice(1) : sha;
        if (beforeCommit && !lines.length) {
          const parents = await git(repo, ['rev-list', '--parents', '--max-count=1', sha, '--']);
          fork = parents.trim().split(' ')[1] || sha;
        }
        if (!fork) continue;
        const refs = (await git(repo, ['for-each-ref', '--format=%(refname)', '--contains', fork, root])).split('\n');
        found.set(sha, refs.filter(ref => ref.startsWith(root)).map(ref => ref.slice(root.length)).filter(name => name !== 'HEAD'));
      } catch { /* The commit is gone from this clone. */ }
    }
  };
  await Promise.all([next(), next(), next(), next()]);
  return found;
}

// The branch a commit was made for, by name without the remote: the upstream of
// the branch that has the commit, or the only one it can be meant for. A topic
// branch from a point several branches share, without an upstream, has none:
// the distance to them does not tell. held: holdingBranches of the commits.
async function targetBranches(repo, shas, held) {
  const found = new Map();
  if (!shas.length) return found;
  held ||= await holdingBranches(repo, shas, { beforeCommit: true });
  const head = (await git(repo, ['symbolic-ref', '--quiet', 'HEAD']).catch(() => '')).trim();
  for (const sha of new Set(shas)) {
    const names = held.get(sha);
    if (!names?.length) continue;
    const local = (await git(repo, ['for-each-ref', '--format=%(refname)%00%(upstream)', '--contains', sha, 'refs/heads']).catch(() => ''))
      .split('\n').filter(Boolean).map(line => line.split('\0')).filter(([, upstream]) => upstream.startsWith('refs/remotes/'));
    const current = local.filter(([name]) => name === head), tracking = current.length ? current : local;
    const upstreams = [...new Set(tracking.map(([, upstream]) => upstream.split('/').slice(3).join('/')))];
    // An upstream that does not have the starting point contradicts it.
    const target = upstreams.length ? upstreams.length === 1 && names.includes(upstreams[0]) && upstreams[0] : names.length === 1 && names[0];
    if (target) found.set(sha, target);
  }
  return found;
}

// A commit must be on its target branch, either by ancestry or by Change-Id
// after a rebase or cherry-pick on submit. commit.target names the branch
// saved with the review. Otherwise check every branch the commit can be
// meant for: on a neighbouring one it may be the change this one was ported
// from. An amended version that is simply off the current branch has not landed.
async function landedCommits(repo, commits) {
  const landed = new Set(), targets = new Map();
  if (!commits.length) return { landed, targets };
  const remote = await mainRemote(repo).catch(() => undefined);
  if (!remote) return { landed, targets };
  const root = `refs/remotes/${remote}/`, unknown = commits.filter(commit => !commit.target).map(commit => commit.sha);
  const held = unknown.length ? await holdingBranches(repo, unknown, { beforeCommit: true }) : new Map();
  const guessed = await targetBranches(repo, unknown, held);
  const ids = new Map();
  const landedOn = async branch => {
    if (!ids.has(branch)) {
      ids.set(branch, new Set(changeIds(await git(repo, ['log', '-z', '--max-count=5000', '--format=%(trailers:key=Change-Id,valueonly)', root + branch, '--']).catch(() => ''))
        .flatMap(record => record.split('\n').map(id => id.trim())).filter(Boolean)));
    }
    return ids.get(branch);
  };
  for (const { sha, changeId, target = guessed.get(sha) } of commits) {
    if (target) targets.set(sha, target);
    const branches = target ? [target] : held.get(sha) || [];
    if (!branches.length) continue;
    // The same SHA can have been pushed to a topic branch for testing.
    const containing = await git(repo, ['for-each-ref', '--format=%(refname)', '--contains', sha, root]).catch(() => '');
    const refs = new Set(containing.split('\n'));
    const missing = branches.filter(branch => !refs.has(root + branch));
    if (!missing.length || changeId && (await Promise.all(missing.map(landedOn))).every(set => set.has(changeId))) landed.add(sha);
  }
  return { landed, targets, held };
}

module.exports = { git, repositoryRoot, currentBranch, resolveCommit, listCommits, safeGitPath, readFileAtCommit, branchBase, mergedCommits, landedCommits, targetBranches, holdingBranches };
