'use strict';
/**
 * 提审前合规回归（2026-12-05）：团队长池默认关闭（Niat 决策「提审前关团队长池（比例改0）」）。
 * 背景：团队长 8% 按链上最近 V2+ 分配属微信「团队计酬」风险且用户文案未披露，
 * 默认方案改为 平台10% / 直推70% / 间推20% / 团队长0%（四项和=1，过批次 A 开关校验）。
 * 本文件断言：
 * ① 默认比例口径与校验；
 * ② 四级链 A→B→C→D 实跑订单：即使链上有在册团队长，团队长 0 到账、直推 70% 不变、资金守恒；
 * ③ 分配跑批在 leader=0 时被守卫关闭：存量池余额保留、不发、不写出账流水；
 * ④ 守卫读当前开关：leader 改回 >0 后分配恢复（关闭是开关驱动，不是删代码）。
 * ⚠️ 生产 DB 已有旧开关值时代码默认不生效：部署后须 GET /api/admin/switches 核对、必要时 POST 改值。
 */
const test = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../src/store');
const { DEFAULTS, validateSwitchValue } = require('../src/domain/config');
const commission = require('../src/domain/commission');
const svc = require('../src/services');

const LEGACY_PLAN = { platform: 0.02, leader: 0.08, direct: 0.70, indirect: 0.20 };

test('默认方案 A：平台10% / 直推70% / 间推20% / 团队长0%，四项和=1 且过开关校验', () => {
  assert.deepStrictEqual(DEFAULTS.commissionPlanA, { platform: 0.10, leader: 0, direct: 0.70, indirect: 0.20 });
  assert.doesNotThrow(() => validateSwitchValue('commissionPlanA', DEFAULTS.commissionPlanA));
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  assert.deepStrictEqual(db.switches.get('commissionPlanA'), DEFAULTS.commissionPlanA);
});

test('四级链实跑：团队长在册也 0 到账，直推 70% 不变，资金守恒', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  db.categories.insert({ id: 'c1', name: '粮油食品', r: 0.2 });
  db.products.insert({
    id: 'p1', categoryId: 'c1', name: '大米', priceFen: 1000, costFen: 300,
    taxFeeRate: 0.06, opCostFen: 50, deliveryType: 'store', status: 'on_sale',
  });
  // 四级邀请链 A → B → C → D（D 为买家，C 直推、B 间推、A 链上最近团队长）
  db.users.insert({ id: 'A', nickname: 'A' });
  db.users.insert({ id: 'B', nickname: 'B', directUserId: 'A' });
  db.users.insert({ id: 'C', nickname: 'C', directUserId: 'B' });
  db.users.insert({ id: 'D', nickname: 'D', directUserId: 'C' });
  // 降低等级门槛并给 B/C 各补一笔已过售后期的历史支付单，使 A 成为在册团队长（V2）
  db.switches.set('levelThresholds', { V1: 1, V2: 2, V3: 1000, V4: 10000, V5: 100000, V6: 1000000 });
  const old = new Date(Date.now() - 8 * 86400000).toISOString();
  for (const uid of ['B', 'C']) {
    db.orders.insert({ userId: uid, payType: 'WX_PAY', status: 'done', paidFen: 1000, paidAt: old, createdAt: old });
  }
  assert.strictEqual(svc.levelProfile(db, 'A').level, 'V2', '前置：A 应为在册团队长');

  const { order } = svc.createOrder(db, { userId: 'D', productId: 'p1', idempotencyKey: 'chain1' });
  assert.strictEqual(order.directUserId, 'C');
  assert.strictEqual(order.indirectUserId, 'B');
  assert.strictEqual(order.leaderUserId, 'A', '归属推导不变：链上最近团队长仍为 A（只是份额为 0）');
  svc.onPaid(db, { orderId: order.id });

  const rec = db.commissionRecords.where((r) => r.orderId === order.id)[0];
  assert.ok(rec && rec.baseFen > 0);
  const s = rec.splitFen;
  assert.strictEqual(s.leader, 0, '团队长份额恒为 0');
  assert.strictEqual(s.direct, Math.floor(rec.baseFen * 0.70), '直推仍为 70%');
  assert.ok(s.direct > 0);
  // 资金守恒：五项合计 = 基数（平台含尾差，间推关闭份额进排队分红池）
  assert.strictEqual(s.platform + s.direct + s.indirect + s.leader + s.indirectToPool, rec.baseFen);
  // 直推冻结到账，团队长无任何收益账户/流水，池内无入账
  assert.strictEqual(db.earnings.get('C').frozenFen, s.direct);
  assert.ok(!db.earnings.get('A'), '团队长不应建收益账户');
  assert.strictEqual(db.leaderPoolFlows.all().length, 0, '不应产生团队长池流水');
  assert.strictEqual(commission.leaderPoolBalanceFen(db), 0);
  // 平台份额（含原团队长 8% 并入的 10% 口径）+ 间推关闭份额进入排队分红池
  const poolIn = db.dividendPoolFlows.where((f) => f.orderId === order.id && f.direction === 'in')
    .reduce((sum, f) => sum + f.fen, 0);
  assert.strictEqual(poolIn, s.platform + s.indirectToPool);

  // 跑批在默认口径下同样不发（池为空 + 守卫关闭）
  const r = commission.distributeLeaderPoolJob(db, { batchKey: 'chain-b1' });
  assert.strictEqual(r.paidFen, 0);
  assert.strictEqual(r.paidCount, 0);
});

test('存量池守卫：leader=0 时跑批不分配，存量余额保留、无出账流水、留审计', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  // 模拟改默认前已入池的存量（旧方案记账 10000 基数 → 团队长 800 入池）
  commission.bookCommission(db, {
    orderId: 'legacy1', baseFen: 10000, plan: LEGACY_PLAN, indirectEnabled: false,
    directUserId: 'u1', leaderUserId: 'L1',
  });
  assert.strictEqual(commission.leaderPoolBalanceFen(db), 800);

  const r = commission.distributeLeaderPoolJob(db, { batchKey: 'stock-b1' });
  assert.strictEqual(r.paidFen, 0);
  assert.strictEqual(r.paidCount, 0);
  assert.match(r.note, /已关闭/);
  assert.strictEqual(commission.leaderPoolBalanceFen(db), 800, '存量池余额原样保留，不并入其他池');
  assert.strictEqual(db.leaderPoolFlows.where((f) => f.direction === 'out').length, 0, '不得写出账流水');
  assert.ok(!db.earnings.get('L1'), '团队长不得到账');
  const alerts = db.auditLogs.items.filter((a) => a.action === 'leader_dividend.disabled');
  assert.strictEqual(alerts.length, 1);
});

test('守卫读当前开关：leader 改回 >0 后分配恢复（关闭可逆，非删代码）', () => {
  const db = createStore();
  db.switches.set('levelQuarterRewardEnabled', true); // 本文件测开启后的等级/季度路径（总开关默认关见 level-quarter-reward.test.js）
  commission.bookCommission(db, {
    orderId: 'legacy2', baseFen: 10000, plan: LEGACY_PLAN, indirectEnabled: false,
    directUserId: 'u1', leaderUserId: 'L1',
  });
  db.switches.set('commissionPlanA', LEGACY_PLAN); // 后台把团队长比例改回 8%
  const r = commission.distributeLeaderPoolJob(db, { batchKey: 'stock-b2' });
  assert.strictEqual(r.paidFen, 800);
  assert.strictEqual(db.earnings.get('L1').balanceFen, 800);
  assert.strictEqual(commission.leaderPoolBalanceFen(db), 0);
});
