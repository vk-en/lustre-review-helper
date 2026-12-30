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
const agentTab = html.slice(html.indexOf('data-page="agent"'), html.indexOf('data-page="utilities"'));
const other = html.slice(html.indexOf('data-page="other"'), html.indexOf('data-page="language"'));

// The page's own functions, run on stand-ins for the controls of the Agent and Other tabs.
function settings(state) {
  const controls = new Map();
  const $ = id => {
    assert.match(id.startsWith('lensPlan') ? agentTab : other, new RegExp(`id="${id}"`), `${id} is on its tab`);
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
    dimmed: $(`${id}Wrap`).classes.has('off'), tip: $(`${id}Tip`).hidden ? '' : $(`${id}Tip`).textContent, hint: $(`${id}Hint`).textContent });
}
const claude = status => [{ agent: 'codex', status: 'connected' }, { agent: 'claude', status }];

test('the number of lens reviewers can be chosen unless this lreview always runs five', () => {
  const plan = state => { const entry = settings(state)('lensPlan'); return [entry.value, entry.disabled, entry.tip]; };
  assert.deepEqual(plan({ lreview: { status: 'installed', lensPlan: true }, lensPlan: 'one' }), ['one', false, '']);
  assert.deepEqual(plan({ lreview: { status: 'installed' } }), ['auto', false, ''], 'unknown is not missing');
  assert.deepEqual(plan({ lreview: { status: 'installed', lensPlan: false }, lensPlan: 'one' }),
    ['all', true, 'This lreview always runs five lens reviewers. Update it to choose.']);
  // The hint describes the chosen option. Until the first state arrives the page shows that of the default.
  const hint = state => settings(state)('lensPlan').hint, hints = ['auto', 'one', 'all'].map(lensPlan => hint({ lensPlan }));
  assert.match(hints[0], /^One reviewer for a small change, up to five for a large one\./);
  assert.match(hints[1], /^A single reviewer covers all five lenses\./);
  assert.match(hints[2], /each get a reviewer, whatever the change\./);
  assert.equal(hint({}), hints[0]);
  assert.equal(hint({ lreview: { lensPlan: false }, lensPlan: 'one' }), hints[2], 'an older lreview runs five whatever was chosen');
  assert.ok(agentTab.includes(`<p id="lensPlanHint" class="hint">${hints[0]}</p>`));
  const select = /<select id="lensPlan"[^>]*>(.*?)<\/select>/.exec(agentTab)[1];
  assert.deepEqual([...select.matchAll(/value="(\w+)"/g)].map(match => match[1]), ['auto', 'one', 'all']);
});

test('the conflicts report can be chosen only while Claude Code is connected, and hovering says why', () => {
  const report = state => settings(state)('conflictReport');
  const free = { value: undefined, disabled: false, focusable: false, dimmed: false, tip: '', hint: undefined };
  assert.deepEqual(report({ connections: claude('connected'), conflictReport: false }), { ...free, checked: false });
  assert.deepEqual(report({ connections: claude('connected'), conflictReport: true }), { ...free, checked: true });
  for (const status of ['disconnected', 'missing', 'unknown']) for (const chosen of [false, true]) {
    assert.deepEqual(report({ connections: claude(status), conflictReport: chosen }), { value: undefined, checked: false, disabled: true, focusable: true, dimmed: true, hint: undefined,
      tip: 'Claude Code is not connected. Sign in to it under Accounts.' }, `${status}, chosen before: ${chosen}`);
  }
  // Still being checked after a start: the choice shows, but cannot be changed yet.
  for (const connections of [claude('checking'), undefined]) {
    const entry = report({ connections, conflictReport: true });
    assert.deepEqual([entry.checked, entry.disabled, entry.tip], [true, true, 'Checking the agent connection…']);
  }
  // The tooltip is drawn by .button-tip on hover and on focus.
  assert.match(other, /<span id="conflictReportWrap" class="button-tip[^"]*"><label[^>]*><input id="conflictReport" type="checkbox"/);
  assert.match(other, /<p id="conflictReportHint" class="hint">[^<]*Without conflicts, and for local commits, there is none\. Works only with Claude Code for now\.<\/p>/);
});

test('the signature is set at the end of the Agent tab, connected agent or not', () => {
  assert.equal(html.split('id="gerritBotSettings"').length, 2, 'in one place only');
  const models = agentTab.slice(agentTab.indexOf('id="modelSettings"'), agentTab.indexOf('id="gerritBotSettings"'));
  assert.ok(agentTab.includes('id="gerritBotSettings"') && agentTab.includes('id="gerritSignatureDetails"') && agentTab.includes('id="gerritBotSaved"'));
  // The choice of a model hides while no agent is connected. The signature is outside of it.
  const count = pattern => (models.match(pattern) || []).length;
  assert.equal(count(/<div\b/g) + 1, count(/<\/div>/g), 'the block of the model is closed before the signature');
});

// The Claude Code account field of the Agent tab, on stand-ins for its controls.
function accountField(state) {
  const controls = {};
  const $ = id => {
    assert.match(html, new RegExp(`id="${id}"`));
    return controls[id] ||= { classList: { toggle: (name, on) => { controls[id].warned = on; } }, replaceChildren(...options) { this.options = options; } };
  };
  const start = page.indexOf('let accountChoices;'), end = page.indexOf("on('claudeAccount', 'change'");
  assert.ok(start > 0 && end > start);
  Function('$', 'state', 't', 'Option', `${page.slice(start, end)}\nrenderAccountChoice();`)($, state, text => text,
    function Option(text, value) { Object.assign(this, { text, value }); });
  return { hidden: controls.claudeAccountField.hidden, value: controls.claudeAccount.value, disabled: controls.claudeAccount.disabled,
    options: controls.claudeAccount.options.map(option => [option.text, option.value, option.disabled]), hint: controls.claudeAccountHint.textContent, warned: controls.claudeAccountHint.warned };
}

test('the account for reviews can be chosen among the connected ones, and a lost one stays chosen with a warning', () => {
  const work = { id: 'a1', name: 'Work', status: 'connected' }, home = { id: 'b2', name: 'Home', status: 'disconnected' };
  const state = { agent: 'claude', connections: claude('connected') };
  assert.equal(accountField({ ...state, claudeAccounts: [] }).hidden, true, 'nothing to choose from');
  assert.equal(accountField({ ...state, agent: 'codex', claudeAccounts: [work] }).hidden, true, 'other agents have one account');
  const main = accountField({ ...state, claudeAccounts: [work, home] });
  assert.deepEqual([main.hidden, main.value, main.disabled, main.warned], [false, '', false, false]);
  assert.deepEqual(main.options, [['Main', '', false], ['Work', 'a1', false], ['Home · Disconnected', 'b2', true]]);
  assert.equal(accountField({ ...state, busy: true, claudeAccounts: [work] }).disabled, true, 'not during a review');
  const signedOut = accountField({ ...state, claudeAccounts: [work, home], claudeAccount: home });
  assert.deepEqual([signedOut.value, signedOut.hint, signedOut.warned], ['b2', 'This account is not connected. Sign in to it under Accounts, or choose another one.', true]);
  const removed = accountField({ ...state, claudeAccounts: [], claudeAccount: { id: 'c3', status: 'removed' } });
  assert.deepEqual([removed.hidden, removed.value, removed.options.at(-1), removed.hint, removed.warned],
    [false, 'c3', ['Choose account…', 'c3', true], 'This account was removed. Choose another one.', true]);
});
