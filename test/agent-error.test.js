'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { agentError, redact } = require('../src/agent-error');
const { callTool } = require('../src/bridge');
const { ReviewService } = require('../src/service');
const { temporary, script } = require('./helpers');

const agents = { auggie: 'Auggie', claude: 'Claude Code', codex: 'Codex' };

test('an agent that fails to list its models tells an MCP client why, without its own output', async t => {
  const directory = await temporary(t), marker = 'MARKER-of-private-output';
  const failures = [
    ['Not logged in', /is not signed in/], ['getaddrinfo ENOTFOUND api.example.com', /could not reach its service/], ['Cannot parse settings', /stopped with an error/],
  ];
  await Promise.all(Object.entries(agents).flatMap(([agent, name]) => failures.map(async ([reason, expected], index) => {
    const binary = await script(directory, `${agent}-${index}`, `console.log(${JSON.stringify(marker)});console.error(${JSON.stringify(`${reason}: ${marker}`)});process.exitCode = 3;`);
    const service = new ReviewService({ storage: directory, discoverModels: () => require(`../src/${agent}`).listModels(binary) });
    await assert.rejects(callTool(service, 'list_models', { agent }), error => {
      assert.match(error.message, expected);
      assert.ok(error.message.startsWith(name), error.message);
      assert.ok(!error.message.includes(marker) && !error.message.includes(reason), error.message);
      assert.equal(error.details, `${reason}: ${marker}`, 'kept for the local log');
      return true;
    });
  })));
});

test('an error an agent answers with stays in the local details as well', async t => {
  const directory = await temporary(t);
  const answers = { codex: '{id:JSON.parse(line).id,error:{message:"Incorrect API key provided: sk-made-up-key-1"}}',
    claude: '{type:"control_response",response:{request_id:JSON.parse(line).request_id,subtype:"error",error:"Incorrect API key provided: sk-made-up-key-1"}}' };
  for (const [agent, answer] of Object.entries(answers)) {
    const binary = await script(directory, agent, `require('readline').createInterface({input:process.stdin}).on('line',line=>console.log(JSON.stringify(${answer})));`);
    await assert.rejects(require(`../src/${agent}`).listModels(binary), error => {
      assert.match(error.message, /stopped with an error/);
      assert.equal(error.details, 'Incorrect API key provided: ***');
      return true;
    });
  }
});

test('keys, sign-in data and addresses are taken out of what goes to the local log', () => {
  for (const [text, expected] of [
    ['OPENAI_API_KEY=sk-made-up-1234567', 'OPENAI_API_KEY=***'],
    ['Authorization: Bearer made.up.value', 'Authorization: ***'],
    ['sent bearer made.up.value', 'sent bearer ***'],
    ['{"access_token":"made up","status":401}', '{"access_token":***,"status":401}'],
    ['https://someone:made-up@host.example/x for someone@host.example', 'https://***@host.example/x for ***'],
    ['rejected ghp_madeupmadeup', 'rejected ***'],
    [`opaque ${'Ab9_'.repeat(12)}`, 'opaque ***'],
    ['\x1b[31mred\x1b[0m error', 'red error'],
    [`commit ${'a1'.repeat(20)} is missing`, `commit ${'a1'.repeat(20)} is missing`],
    ['/a/folder/with-quite-a-long-name-in-the-middle/file.js:12', '/a/folder/with-quite-a-long-name-in-the-middle/file.js:12'],
  ]) assert.equal(redact(text), expected);
  assert.equal('details' in agentError('Codex', ''), false);
});
