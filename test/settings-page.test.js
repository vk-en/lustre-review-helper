'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { reviewHtml } = require('../src/view');
const { translator } = require('../src/l10n');

const page = fs.readFileSync(path.join(__dirname, '..', 'media', 'review.js'), 'utf8');
const webview = { cspSource: 'vscode-resource:', asWebviewUri: uri => uri };
const vscode = { Uri: { joinPath: (_, ...parts) => parts.join('/') } };
const html = reviewHtml(webview, vscode, '', translator('en', {}));
const other = html.slice(html.indexOf('data-page="other"'), html.indexOf('data-page="language"'));

// The page's own functions, run on stand-ins for the controls of the Other tab.
function settings(state) {
  const controls = new Map();
  const $ = id => {
    assert.match(other, new RegExp(`id="${id}"`), `${id} is on the Other tab`);
    if (!controls.has(id)) {
      const classes = new Set();
      controls.set(id, { classes, classList: { toggle: (name, on) => on ? classes.add(name) : classes.delete(name) } });
    }
    return controls.get(id);
  };
  const start = page.indexOf('function settingBlocked('), end = page.indexOf('\n}\n', page.indexOf('function renderReviewSettings(')) + 3;
  assert.ok(start > 0 && end > start);
  Function('$', 'state', 't', `${page.slice(start, end)}\nrenderReviewSettings();`)($, state, (text, values = {}) =>
    text.replace(/\{(\w+)\}/g, (_, name) => values[name]));
  return id => ({ value: $(id).value, checked: $(id).checked, disabled: $(id).disabled, focusable: $(`${id}Wrap`).tabIndex === 0,
    dimmed: $(`${id}Wrap`).classes.has('off'), tip: $(`${id}Tip`).hidden ? '' : $(`${id}Tip`).textContent });
}
const claude = status => [{ agent: 'codex', status: 'connected' }, { agent: 'claude', status }];

test('the conflicts report can be chosen only while Claude Code is connected, and hovering says why', () => {
  const report = state => settings(state)('conflictReport');
  const free = { value: undefined, disabled: false, focusable: false, dimmed: false, tip: '' };
  assert.deepEqual(report({ connections: claude('connected'), conflictReport: false }), { ...free, checked: false });
  assert.deepEqual(report({ connections: claude('connected'), conflictReport: true }), { ...free, checked: true });
  for (const status of ['disconnected', 'missing', 'unknown']) for (const chosen of [false, true]) {
    assert.deepEqual(report({ connections: claude(status), conflictReport: chosen }), { value: undefined, checked: false, disabled: true, focusable: true, dimmed: true,
      tip: 'Claude Code is not connected. Sign in to it under Accounts.' }, `${status}, chosen before: ${chosen}`);
  }
  // Still being checked after a start: the choice shows, but cannot be changed yet.
  for (const connections of [claude('checking'), undefined]) {
    const entry = report({ connections, conflictReport: true });
    assert.deepEqual([entry.checked, entry.disabled, entry.tip], [true, true, 'Checking the agent connection…']);
  }
  // The tooltip is drawn by .button-tip on hover and on focus.
  assert.match(other, /<span id="conflictReportWrap" class="button-tip[^"]*"><label[^>]*><input id="conflictReport" type="checkbox"/);
  assert.match(other, /<p id="conflictReportHint" class="hint">[^<]*Works only with Claude Code for now\.<\/p>/);
});
