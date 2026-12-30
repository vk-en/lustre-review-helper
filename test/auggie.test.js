'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const { temporary, script }=require('./helpers');
const { listModels }=require('../src/auggie');

test('Augment discovers the account catalog using the official CLI', async t => {
  const root=await temporary(t);
  const cli=await script(root,'auggie',`
    require('assert/strict').deepEqual(process.argv.slice(2),['model','list','--json']);
    console.log(JSON.stringify({defaultModelId:'available-model',models:[
      {id:'available-model',displayName:'Account Model',effortLevels:['low'],selectableEffortLevels:['off','minimal','high','xhigh']},
      {id:'hidden',disabled:true},{id:'no-effort',effortLevels:['low'],selectableEffortLevels:[]},
      {id:'legacy',effortLevels:[{value:'low'},'high']}
    ]}));`);
  const models=await listModels(cli);
  assert.deepEqual(models.map(m=>m.id),['available-model','no-effort','legacy']);
  assert.equal(models[0].isDefault,true);
  assert.deepEqual(models.map(m=>m.efforts),[['high','xhigh'],[],['low','high']]);
});

test('Augment authentication errors explain how to sign in', async t => {
  const root=await temporary(t), cli=await script(root,'auggie',`console.error('Not logged in');process.exit(1);`);
  await assert.rejects(listModels(cli),{ message: 'Auggie is not signed in, or its sign-in has expired. Open AI Settings to sign in.' });
});
