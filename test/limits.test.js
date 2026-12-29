'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { AccountLimits, codexLimits, claudeLimits } = require('../src/limits');

test('missing and invalid account limits are unknown, never invented as zero usage', () => {
  assert.equal(codexLimits({}), null);
  assert.equal(codexLimits({rateLimits:{primary:{usedPercent:null,windowDurationMins:300}}}), null);
  assert.equal(claudeLimits({rate_limits:{five_hour:{utilization:'50'}}}), null);
  assert.equal(claudeLimits({rate_limits:{five_hour:{utilization:0}}}).windows[0].usedPercent, 0);
});

test('Claude monthly spend, limit and reset come from extra usage', () => {
  const now = Date.UTC(2026, 11, 29, 17), january = Date.UTC(2027, 0, 1) / 1000;
  const spend = (extra, at = now) => {
    const found = claudeLimits({rate_limits:{five_hour:null,extra_usage:{is_enabled:true,monthly_limit:35000,used_credits:12050,currency:'USD',...extra}}}, at)?.spend;
    if (found) { assert.ok(found.observedAt); delete found.observedAt; }
    return found;
  };
  assert.deepEqual(spend(), {used:120.5,limit:350,reached:false,currency:'USD',resetsAt:january}, 'spend is known without time windows');
  assert.equal(spend({}, Date.UTC(2027, 0, 31, 23, 59)).resetsAt, Date.UTC(2027, 1, 1) / 1000);
  assert.equal(spend({}, january * 1000).resetsAt, Date.UTC(2027, 1, 1) / 1000, 'the first of the month at 00:00 UTC starts a new period');
  assert.equal(spend({used_credits:31402.5}).used, 314.03, 'fractions of a cent are rounded');
  assert.deepEqual([spend({monthly_limit:null}).limit, spend({monthly_limit:null}).reached], [null, false], 'no personal limit is not zero');
  assert.equal(spend({used_credits:35012}).reached, true);
  assert.equal(spend({is_enabled:false,used_credits:35012}).reached, true, 'a reached limit stays visible when Claude turns paid usage off');
  assert.equal(spend({monthly_limit:null,spend_limit_reached:true}).reached, true);
  for (const disabled_reason of ['org_spend_cap_reached','group_spend_limit_reached','member_spend_limit_reached']) {
    assert.deepEqual(spend({is_enabled:false,disabled_reason}), {used:120.5,limit:350,reached:true,currency:'USD',resetsAt:january});
  }
  assert.equal(spend({is_enabled:false,disabled_reason:'org_level_disabled'}), undefined, 'paid usage is off');
  assert.equal(spend({currency:'jpy',monthly_limit:5000,used_credits:1200}).used, 1200, 'yen have no minor units');
  assert.equal(spend({shows_credits:true}).credits, true);
  assert.equal(spend({is_enabled:false}), undefined);
  assert.equal(spend({is_enabled:false,user_disabled:true,used_credits:35012}), undefined);
  assert.equal(spend({monthly_limit:0,used_credits:0}), undefined, 'only the usage of the plan is allowed');
  for (const bad of [{used_credits:null},{used_credits:'12050'},{currency:'dollars'},{currency:['USD']},{monthly_limit:undefined},{monthly_limit:'35000'}]) assert.equal(spend(bad), undefined);
});

test('sign-ins without account limits are told apart from missing data', () => {
  const limits = claudeLimits({rate_limits_available:false,rate_limits:null});
  assert.equal(limits.unsupported, true); assert.deepEqual(limits.windows, []);
  assert.equal(claudeLimits({rate_limits:null}), null);
  assert.throws(() => claudeLimits({rate_limits_available:true,rate_limits:null}), /could not read/, 'a failed request keeps the last known limits');
});

test('a review updates the time windows and keeps the monthly spend', async () => {
  const observedAt = new Date(200000).toISOString(), spend = {used:120.5,limit:350,observedAt};
  const cache = new AccountLimits({claude:async()=>({windows:[],spend,observedAt})}, ()=>{}, {now:()=>200000});
  await cache.refresh('claude');
  const windows = [{minutes:300,usedPercent:40,resetsAt:900000}];
  cache.seed('claude', {windows,observedAt:new Date(260000).toISOString()});
  assert.equal(cache.get('claude').source, 'review');
  assert.deepEqual(cache.get('claude').snapshot, {windows,spend,observedAt:new Date(260000).toISOString()});
  cache.dispose();
});

test('limits are cached separately per agent, throttled, and preserve snapshots on failure', async () => {
  let now = 200000, calls = 0, fail = false;
  const snapshot = { windows:[{minutes:300,usedPercent:10,resetsAt:900000}],observedAt:new Date(now).toISOString() };
  const cache = new AccountLimits({claude:async()=>{ calls++; if(fail) throw new Error('offline'); return snapshot; }}, ()=>{}, {now:()=>now});
  await cache.refresh('claude'); await cache.refresh('claude');
  assert.equal(calls, 1);
  assert.equal(cache.get('codex').snapshot, undefined);
  assert.equal(cache.get('claude').source, 'account');
  cache.seed('claude', {...snapshot,observedAt:new Date(now-1000).toISOString()});
  assert.equal(cache.get('claude').source, 'account', 'older reviews do not overwrite fresh limits');
  now += 60000; fail = true; await cache.refresh('claude');
  assert.equal(cache.get('claude').error, true);
  assert.equal(cache.get('claude').snapshot, snapshot);
  cache.dispose();
});

test('invalidation aborts pending queries and discards their late results', async () => {
  let resolve, signal, changes = 0;
  const cache = new AccountLimits({codex: options => { signal=options.signal; return new Promise(r=>{resolve=r;}); }}, ()=>changes++);
  const pending = cache.refresh('codex');
  await cache.refresh('codex'); assert.equal(changes, 1, 'duplicate queries are coalesced');
  cache.invalidate(); assert.equal(signal.aborted, true);
  resolve({windows:[{minutes:10080,usedPercent:90}]}); await pending;
  assert.equal(cache.get('codex').snapshot, undefined);
  assert.equal(changes, 1);
  cache.dispose();
});
