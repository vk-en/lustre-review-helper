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

// The limits under the account cards, with the page's own functions on stand-in elements.
function limitCards() {
  const element = (tag, text, className) => ({ tag, text, className, children: [], append(...nodes) { this.children.push(...nodes); }, replaceChildren(...nodes) { this.children = nodes; this.drawn = (this.drawn || 0) + 1; },
    get childNodes() { return this.children; }, setAttribute() {} });
  const blocks = Object.fromEntries(['codex', 'claude', 'auggie'].map(agent => {
    assert.match(html, new RegExp(`<p id="${agent}ConnectionHint" class="hint"></p>\\s*<div id="${agent}Limits" class="limits" hidden></div>\\s*</section>`), `${agent} has room for them on its card`);
    return [`${agent}Limits`, element('div')];
  }));
  const part = (from, to) => { const start = page.indexOf(from), end = page.indexOf(to, start); assert.ok(start > 0 && end > start, from); return page.slice(start, end); };
  const code = [part('// The limits of an account as meters', 'function renderLimits('), part('// The limits of the main sign-ins', 'function renderConnections(')].join('\n');
  const render = Function('$', 'element', 't', 'known', 'duration', 'formatNumber', 'LOCALE', `${code}\nreturn renderConnectionLimits;`)(id => blocks[id], element,
    (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]), Number.isFinite, seconds => `${Math.round(seconds / 60)}m`, String, 'en');
  const words = node => [node.text, ...node.children.map(words)].filter(Boolean).join(' ');
  return entry => { render(entry); const block = blocks[`${entry.agent}Limits`]; return block.hidden ? undefined : { lines: block.children.map(words), drawn: block.drawn }; };
}

test('each connected account shows its limits, or why there are none', () => {
  const card = limitCards(), now = Date.now(), ago = minutes => new Date(now - minutes * 60000).toISOString(), lines = entry => card({ status: 'connected', ...entry })?.lines;
  const window = { minutes: 10080, usedPercent: 59, resetsAt: null }, spend = { used: 2.5, limit: 350, currency: 'USD', reached: false, resetsAt: null, observedAt: ago(0) };
  assert.equal(card({ agent: 'codex', status: 'checking' }), undefined);
  assert.equal(card({ agent: 'codex', status: 'disconnected', limits: { snapshot: { windows: [window] } } }), undefined, 'not of a signed-out account');
  assert.deepEqual(lines({ agent: 'codex', limits: { loading: true } }), ['Checking account limits…']);
  assert.deepEqual(lines({ agent: 'codex', limits: { snapshot: null } }), ['Current limits not available for this account.'], 'an answer without limits ends the check at once');
  assert.deepEqual(lines({ agent: 'codex', limits: { error: true } }), ['Could not refresh account limits. Will retry automatically.']);
  assert.deepEqual(lines({ agent: 'codex', limits: { snapshot: { windows: [window], observedAt: ago(0) } } }), ['Weekly 41% remaining']);
  assert.deepEqual(lines({ agent: 'codex', limits: { snapshot: { windows: [window], observedAt: ago(7) }, error: true } }),
    ['Weekly 41% remaining', 'Refresh unavailable · last known limits · updated 7m ago'], 'old numbers say so');
  assert.deepEqual(lines({ agent: 'claude', limits: { snapshot: { windows: [], spend, observedAt: ago(0) } } }), ['Monthly spend $347.50 remaining $2.50 of $350 spent']);
  assert.deepEqual(lines({ agent: 'claude', limits: { snapshot: { windows: [], unsupported: true, observedAt: ago(0) } } }), ['Claude does not report limits for this sign-in.']);
  assert.deepEqual(lines({ agent: 'auggie' }), ['Auggie CLI does not report account limits.']);
  // Drawn again only for something new, so that a hint under the pointer stays.
  const entry = { agent: 'claude', status: 'connected', limits: { snapshot: { windows: [window], observedAt: ago(0) } } }, { drawn } = card(entry);
  if (Math.floor(Date.now() / 60000) === Math.floor(now / 60000)) assert.equal(card({ ...entry, limits: { ...entry.limits, loading: true } }).drawn, drawn);
});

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
