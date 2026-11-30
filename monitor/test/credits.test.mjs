import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {normalizeQuota} from '../backend/monitor.mjs';
const {codexCreditLabel}=createRequire(import.meta.url)('../ui/credits.js');
test('credit balances retain precision and distinguish stale, missing, unlimited and zero',()=>{
  const read=(balance,extra={})=>normalizeQuota({credits:{balance,hasCredits:true,unlimited:false,...extra},creditFallback:true});
  assert.equal(codexCreditLabel(read('12345.00001000'),true,false),'12,345.00001 · 크레딧 사용 가능');
  assert.equal(codexCreditLabel(read('123.40'),true,true),'123.4 · 마지막 확인값');
  assert.equal(codexCreditLabel(read('5'),false,false),'확인 불가');
  assert.equal(codexCreditLabel(normalizeQuota({}),true,false),'확인 불가');
  assert.equal(codexCreditLabel({...read('0',{hasCredits:false}),creditFallback:false},true,false),'0');
  assert.match(codexCreditLabel(read(null,{unlimited:true}),true,false),/^무제한/);
  assert.match(codexCreditLabel(read(null),true,false),/^잔액 미제공/);
});
