'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { createStore } = require('../src/store'); const coupon = require('../src/domain/coupon');
function setup(db) {
  db.merchants.insert({id:'m', status:'active'}); db.users.insert({id:'u',directUserId:'inv'}); db.users.insert({id:'inv'});
  db.switches.set('verificationServiceFeeRate', .05);
  const c = coupon.createCoupon(db, {merchantId:'m', title:'体验次卡', type:'package',totalTimes:3});
  return coupon.claimCoupon(db, {couponId:c.id,userId:'u'}).code;
}
test('请求幂等、参数冲突和不同请求号分别计次', () => {
  const db = createStore(); const code = setup(db);
  const input = {code,merchantId:'m',amountFen:1000,requestId:'request_1234567890'};
  const a = coupon.redeemCouponAtomic(db,input); const b = coupon.redeemCouponAtomic(db,input);
  assert.equal(a.remainingTimes,2); assert.equal(b.replay,true); assert.equal(b.remainingTimes,2);
  assert.throws(() => coupon.redeemCouponAtomic(db,{...input,amountFen:1100}),/不一致/);
  assert.equal(db.allianceOrders.all().length,1); assert.equal(db.merchantFeeBills.all().length,1);
  assert.equal(coupon.redeemCouponAtomic(db,{...input,requestId:'request_2345678901'}).remainingTimes,1);
});
for (const mode of ['memory','sqlite']) test(mode + ' 注入故障回滚账目与内存、重试仅核销一次', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'bfj-coupon-')); const dbPath = path.join(dir,'test.db');
  const db = createStore(mode === 'sqlite' ? {sqlitePath:dbPath} : {}); const code = setup(db);
  const input = {code,merchantId:'m',amountFen:1000,requestId:'request_3456789012'};
  const original = db.merchantFeeBills.insert; db.merchantFeeBills.insert = () => { throw Error('injected'); };
  assert.throws(() => coupon.redeemCouponAtomic(db,input),/injected/);
  db.merchantFeeBills.insert = original;
  assert.equal(db.couponClaims.all()[0].usedTimes,0); assert.equal(db.allianceOrders.all().length,0);
  assert.equal(db.commissionRecords.all().length,0); assert.equal(db.earnings.all().length,0);
  assert.equal(db.couponRedeemRequests.all().length,0);
  assert.equal(coupon.redeemCouponAtomic(db,input).remainingTimes,2);
  if (mode === 'sqlite') {
    const db2 = createStore({sqlitePath:dbPath});
    assert.equal(coupon.redeemCouponAtomic(db2,input).replay,true);
    assert.equal(db2.couponClaims.all()[0].usedTimes,1);
  }
  fs.rmSync(dir,{recursive:true,force:true});
});
test('取消先到封存请求，迟到核销被拒；核销先到返回原结果', () => {
  const db = createStore(); const code = setup(db);
  const first = {code, merchantId:'m', amountFen:1000, requestId:'request_cancel_123456'};
  assert.equal(coupon.cancelRedeemRequest(db, first).state, 'cancelled');
  assert.throws(() => coupon.redeemCouponAtomic(db, first), /已取消/);
  assert.equal(db.couponClaims.all()[0].usedTimes, 0);
  const next = {...first, requestId:'request_completed_123456'};
  const result = coupon.redeemCouponAtomic(db, next);
  const checked = coupon.cancelRedeemRequest(db, next);
  assert.equal(checked.state, 'completed'); assert.equal(checked.result.remainingTimes, result.remainingTimes);
  assert.equal(db.couponClaims.all()[0].usedTimes, 1);
});
