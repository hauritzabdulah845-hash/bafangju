'use strict';
/**
 * 高-7 回归：广告计费口径漏记平台分成——spentFen 只累计用户奖励部分（40%），
 * 结算时平台 60% 分成被退回商家，商家有效单价从 1 元/IP 变 0.4 元/IP。
 * 修复口径：spentFen 按 chargePerIpFen 累计；差额（charge-reward）记 platformFlows
 * （type=ad_revenue）并划入储备专户（source=ad_revenue，与轮播广告收益同一规则）；
 * 结算退款 = 预算 - charge 口径已消耗。
 */
const test = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../src/store');
const adReward = require('../src/domain/adReward');
const adCenter = require('../src/domain/adCenter');
const quarter = require('../src/domain/quarter');

test('高-7：预算1000/单价100，10 个 IP 全完播后 spent=1000、平台分成600入账、结算退0', () => {
  const db = createStore({});
  db.merchants.insert({ id: 'm1', name: '测试商家' });
  db.switches.set('adRewardEnabled', true);
  const v0 = adReward.createVideo(db, {
    merchantId: 'm1', title: '测试广告', videoUrl: '/uploads/a.mp4', durationS: 10,
    productId: '', budgetFen: 1000, chargePerIpFen: 100, dailyCap: 1000,
  });
  adReward.reviewVideo(db, { videoId: v0.id, approved: true });
  const v = db.adVideos.get(v0.id);
  assert.strictEqual(v.targetIpCount, 10);
  assert.strictEqual(v.rewardPerIpFen, 40);

  for (let i = 0; i < 10; i++) {
    const uid = 'u' + i;
    db.users.insert({ id: uid, nickname: uid, createdAt: new Date(Date.now() - 48 * 3600e3).toISOString() });
    const ip = `10.0.0.${i + 1}`;
    adReward.startWatch(db, { videoId: v.id, userId: uid, ip, now: Date.now() });
    adReward.reward(db, { videoId: v.id, userId: uid, ip, now: Date.now() + 10e3 });
  }

  const after = db.adVideos.get(v.id);
  assert.strictEqual(after.claimedIpCount, 10);
  assert.strictEqual(after.spentFen, 1000); // charge 口径（旧口径为 400）

  const platformAd = db.platformFlows.where((f) => f.type === 'ad_revenue' && f.direction === 'in')
    .reduce((s, f) => s + f.fen, 0);
  assert.strictEqual(platformAd, 600); // 平台 60% 分成入账
  assert.strictEqual(quarter.reserveBalanceFen(db), 600); // 划入储备专户

  const s = adCenter.settleVideo(db, { videoId: v.id });
  assert.strictEqual(s.spentFen, 1000);
  assert.strictEqual(s.refundFen, 0); // 预算全消耗，不再把平台分成退回商家
});
