'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { redact } = require('../src/redact');
const { agentError } = require('../src/agent-error');

const sha = 'a1'.repeat(20);

test('keys, sign-in data and addresses are taken out of what a program printed', () => {
  for (const [text, expected] of [
    ['OPENAI_API_KEY=sk-made-up-1234567', 'OPENAI_API_KEY=***'],
    ['GERRIT_PASS=short', 'GERRIT_PASS=***'],
    ['{"GERRIT_PASS":"some words"}', '{"GERRIT_PASS":***}'],
    ['Authorization: Bearer made.up.value', 'Authorization: ***'],
    ['sent bearer made.up.value', 'sent bearer ***'],
    ['{"access_token":"made up","status":401}', '{"access_token":***,"status":401}'],
    ['{\\"api_key\\": \\"made up\\", \\"status\\": 401}', '{\\"api_key\\": ***, \\"status\\": 401}'],
    ['https://someone:made-up@host.example/x for someone@host.example', 'https://***@host.example/x for ***'],
    ['Incorrect API key provided: sk-proj-madeupmadeup. Check it.', 'Incorrect API key provided: ***. Check it.'],
    ['rejected ghp_madeupmadeup', 'rejected ***'],
    ['rejected AKIAMADEUPMADEUP1234', 'rejected ***'],
    ['got eyJtYWRlIjoxfQ.bWFkZSB1cA.c2lnbmF0dXJl back', 'got *** back'],
    ['-----BEGIN PRIVATE KEY-----\nbWFkZQ/dXA\n-----END PRIVATE KEY-----\nnext', '***\nnext'],
    ['cut -----BEGIN RSA PRIVATE KEY-----\nbWFkZQ/dXA', 'cut ***'],
    [`opaque ${'Ab9_'.repeat(12)}`, 'opaque ***'],
    [`opaque ${'0f3a'.repeat(16)}`, 'opaque ***'],
    ['\x1b[31mred\x1b[0m error', 'red error'],
  ]) assert.equal(redact(text), expected);
  assert.equal(redact(undefined), '');
  assert.equal('details' in agentError('Codex', ''), false);
});

test('what a log needs to be understood stays: commits, names of reviews, files and numbers', () => {
  const other = 'b2c3d4e5f6'.repeat(4);
  for (const text of [`commit ${sha} is missing`, 'commit a1a1a1a is missing', `${sha}..${other}`, `git show ${sha}^!`, `sha: "${sha}"`, `/runs/${sha}/file.c`,
    `Change-Id: I${sha}`, `no change for I${other}.`, 'refs/changes/86/64086/2', 'bad revision origin/b_es6_0',
    `[${sha}_a1a1a1a] 2 finding(s) (0m03s) -> gerrit-review-${sha}_a1a1a1a.json`,
    '[64086_ps2] clean', 'the concurrency-lifecycle-data-semantics-build lens failed', 'token count: 512, limit reached',
    '/a/folder/with-quite-a-long-name-in-the-middle/file.js:12']) assert.equal(redact(text), text);
});

test('MCP filters Gerrit passwords from diagnostics with and without logs', async () => {
  const { callTool } = require('../src/bridge');
  const message = 'GERRIT_PASS=syntheticValue';
  const get = () => ({ id: 'm', results: [{ error: message, diagnostic: message }], log: message });
  for (const include_log of [false, true]) {
    const view = await callTool({ get }, 'get_review', { id: 'm', include_log });
    assert.ok(!JSON.stringify(view).includes('syntheticValue'));
    assert.equal(view.results[0].error, 'GERRIT_PASS=***');
  }
});
