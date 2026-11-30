import assert from 'node:assert/strict';
import test from 'node:test';
import {quotaFromRateLimits} from '../src/providers/codex.js';
const credits = {hasCredits:true, unlimited:false, balance:'12.50'};
const used = {limitId:'codex',primary:{usedPercent:100,windowDurationMins:300},credits,
 rateLimitReachedType:'rate_limit_reached',spendControlReached:false};
function exhausted(overrides:Record<string,unknown>={}){
 return quotaFromRateLimits({ordinaryUsageAllowed:false,rateLimitsByLimitId:{codex:{...used,...overrides}}});
}
test('Codex credit-backed quota permits the ordinary run without altering included usage',()=>{
 for(const balance of ['12.50','0.001',null]){
   const quota=exhausted({credits:{...credits,balance}});
   assert.equal(quota.state,'available');assert.equal(quota.creditFallback,true);
   assert.deepEqual(quota.credits,{...credits,balance});assert.equal(quota.windows?.[0].remainingPercent,0);
 }
 assert.equal(exhausted({credits:{hasCredits:false,unlimited:true,balance:null}}).state,'available');
 const ordinary=quotaFromRateLimits({rateLimits:{credits,primary:{usedPercent:40}}});
 assert.equal(ordinary.state,'available');assert.equal(ordinary.creditFallback,false);assert.deepEqual(ordinary.credits,credits);
});
test('Codex credit fallback rejects unknown or empty balances and honors workspace spending controls',()=>{
 for(const invalid of [null, {balance:'20'},{...credits,hasCredits:false},{...credits,balance:'0.00'},{...credits,balance:'-1'},{...credits,balance:'foo'},{...credits,balance:123}]){
   assert.equal(exhausted({credits:invalid}).state,'exhausted');
 }
 for(const overrides of [{spendControlReached:true},{individualLimit:{remainingPercent:0}},{rateLimitReachedType:'workspace_owner_usage_limit_reached'},{rateLimitReachedType:'workspace_member_credits_depleted'},{rateLimitReachedType:'future_unknown_limit'},{limitId:'another-meter'}]){
   assert.equal(exhausted(overrides).state,'exhausted');assert.equal(exhausted(overrides).creditFallback,false);
 }
 assert.equal(quotaFromRateLimits({rateLimits:{credits},rateLimitsByLimitId:{codex:{...used,credits:null}}}).credits,undefined);
 assert.equal(exhausted({credits:null,rateLimitResetCredits:{availableCount:1}}).state,'exhausted');
});
test('Codex preserves confirmed quota windows without guessing their durations',()=>{
 const quota=quotaFromRateLimits({rateLimits:{primary:{usedPercent:72,windowDurationMins:300,resetsAt:100},secondary:{usedPercent:91,windowDurationMins:10080}}});
 assert.deepEqual(quota.windows,[{id:'five_hour',label:'5시간',usedPercent:72,remainingPercent:28,resetsAt:new Date(100000).toISOString()},{id:'seven_day',label:'주간',usedPercent:91,remainingPercent:9,resetsAt:null}]);
 assert.equal(quotaFromRateLimits({primary:{usedPercent:2}}).windows,undefined);
 assert.equal(quotaFromRateLimits({primary:{usedPercent:null,windowDurationMins:300}}).windows,undefined);
});

test('Codex quota leaves null or missing usage unknown instead of treating it as zero',()=>{
 const quota=quotaFromRateLimits({rateLimits:{primary:{usedPercent:null,resetsAt:null},secondary:{resetsAt:1234}}});
 assert.equal(quota.state,'unknown');assert.equal(quota.usedPercent,undefined);assert.equal(quota.remainingPercent,undefined);assert.equal(quota.resetsAt,undefined);
});

test('Codex quota pairs highest usage with that window reset time',()=>{
 const quota=quotaFromRateLimits({rateLimits:{primary:{usedPercent:75,resetsAt:100},secondary:{usedPercent:20,resetsAt:999}}});
 assert.equal(quota.state,'available');assert.equal(quota.usedPercent,75);assert.equal(quota.remainingPercent,25);assert.equal(quota.resetsAt,100);
});

test('Codex quota uses the latest reset when multiple windows are exhausted',()=>{
 const quota=quotaFromRateLimits({rateLimits:{primary:{usedPercent:100,resetsAt:100},secondary:{usedPercent:100,resetsAt:999}}});
 assert.equal(quota.state,'exhausted');assert.equal(quota.usedPercent,100);assert.equal(quota.remainingPercent,0);assert.equal(quota.resetsAt,999);assert.match(String(quota.note),/multiple quota windows exhausted/);
});
