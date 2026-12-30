'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const media = name => fs.readFileSync(path.join(__dirname, '..', 'media', name), 'utf8');
const page = media('review.js'), styles = media('review.css');
const kinds = JSON.parse(/const FINDING_ORDER = (\[.*?\]);/.exec(page)[1].replaceAll("'", '"'));
const cut = (from, to) => {
  const start = page.indexOf(from), end = page.indexOf(to, start) + to.length;
  assert.ok(start > 0 && end > start, from);
  return page.slice(start, end);
};

test('findings are red for a defect, yellow for a minor one, purple for typo, style and nit, light blue for a note', () => {
  const color = kind => new RegExp(`(?:^|[\\s,])\\.kind-${kind}(?:,[^{]*)? \\{ --f: var\\(--([\\w-]+)`, 'm').exec(styles)?.[1];
  assert.deepEqual(kinds.map(kind => [kind, color(kind)]), [['defect', 'q-bad'], ['minor', 'q-warn'], ['suggestion', 'q-link'],
    ['typo', 'q-ai'], ['style', 'q-ai'], ['nit', 'q-ai'], ['note', 'q-note'], ['other', 'vscode-descriptionForeground']]);
  assert.match(styles, /:root \{ --q-note: #[0-9a-f]{6}; \}/, 'its own colour: a theme can make its cyan purple');
  // Each kind has its own words, in the card, the list and the tooltips.
  const text = Function('tn', `${cut('const FINDING_TEXT = {', '\n};')}\nreturn FINDING_TEXT;`)((n, one, other) => (n === 1 ? one : other).replace('{n}', n));
  assert.deepEqual(Object.keys(text), kinds);
  assert.deepEqual([text.note(1), text.note(3)], ['1 note', '3 notes']);
});

test('the card of a backport says whose problems it found; another review has no such row', () => {
  const sourceChip = Function('chip', 't', `${cut('function sourceChip(', '\n}\n')}\nreturn sourceChip;`)(label => label, text => text);
  assert.deepEqual(['upstream', 'both', 'backport', undefined].map(sourceChip), ['Upstream', 'Upstream / Backport', 'Backport', undefined]);
});

test('conflicts are offered for an open change: a Gerrit review, or a local commit that Gerrit holds as it is', () => {
  const hasOpenChange = Function(`${cut('function hasOpenChange(', '\n}\n')}\nreturn hasOpenChange;`)();
  const patch = status => ({ gerritPatch: { number: 1 }, gerritState: { kind: 'gerrit', status } });
  const local = (state, status) => ({ gerritState: { kind: 'local', link: { state }, status } });
  assert.deepEqual([patch(), patch('NEW'), patch('MERGED'), patch('ABANDONED')].map(hasOpenChange), [true, true, false, false]);
  assert.deepEqual([local('current'), local('current', 'NEW'), local('current', 'MERGED')].map(hasOpenChange), [true, true, false]);
  assert.deepEqual(['outdated', 'merged', 'abandoned', 'none', 'unknown', 'checking'].map(state => hasOpenChange(local(state))), Array(6).fill(false));
  assert.equal(hasOpenChange({}), false);
});

test('the card says that no conflicts report was needed, until the conflicts are checked again', () => {
  const element = (tag, text) => ({ text, children: [], append(...items) { this.children.push(...items); }, addEventListener() {} });
  const names = ['element', 't', 'send', 'foldable', 'known', 'price', 'conflictList'];
  const patchConflicts = Function(...names, `${cut('function patchConflicts(', '\n}\n')}\nreturn patchConflicts;`)(element, text => text, () => {},
    (key, text) => element('details', text), value => value !== null, value => `$${value}`, section => section.append(element('p', 'The list')));
  const lines = (conflictReport, conflictScan) => patchConflicts({ id: 'r', conflictScan, results: [{ conflicts: { data: {} }, conflictReport }] }).children.slice(1).map(item => item.text);
  assert.deepEqual(lines({ clean: true }), ['The list', 'No conflicts report was needed.']);
  assert.deepEqual(lines({ clean: true }, { data: {} }), ['The list'], 'the new check has its own result');
  assert.deepEqual(lines(undefined), ['The list'], 'not asked for');
  assert.deepEqual(lines({ failed: true }), ['Claude Code could not write the conflicts report. See the review log.', 'The list']);
  assert.deepEqual(lines({ text: 'Move it.', costUsd: 1 }), ['Conflicts report by Claude Code · $1', 'The list']);
});

test('a Merge Conflict is explained alike on every card, with the open patches below it', () => {
  assert.equal(page.match(/conflictWords\(/g).length, 3);
  const words = Function('t', `${cut('const conflictWords =', '{ ps, branch });\n')}return conflictWords;`)((text, values) => text.replace(/\{(\w+)\}/g, (all, name) => values[name]));
  assert.match(words(2, 'b_es7_0'), /^Gerrit cannot merge PS 2 into b_es7_0 on its own\. If it builds on patches that are still open, .*Otherwise it needs a rebase\.$/);
});

test('files with inherited problems are listed like the others', () => {
  const findingFiles = Function(`${cut('const FINDING_ORDER =', ';\n')}${cut('const commitFile =', ';\n')}${cut('const findingKind =', ';\n')}${cut('function findingFiles(', '\n}\n')}\nreturn findingFiles;`)();
  assert.deepEqual(findingFiles({ results: [{ comments: [{ file: 'COMMIT_MSG', message: '(minor) No Fixes: tag.' },
    { file: 'osp_sync.c', message: '(note) UPSTREAM: Gone.', unresolved: false }, { file: 'osp_sync.c', message: '(defect) UPSTREAM: Leak.', unresolved: false }] }] }),
  [['osp_sync.c', ['defect', 'note']], ['/COMMIT_MSG', ['minor']]], 'the worst first, the commit message last');
});
