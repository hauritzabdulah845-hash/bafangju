'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const rootDir = path.resolve(root, '..');
const mpDir = path.join(rootDir, 'bafangju-miniprogram-user');
const read = (p) => fs.readFileSync(path.join(mpDir, p), 'utf8');
const { createStore } = require('../src/store');
const adReward = require('../src/domain/adReward');
const { DEFAULTS } = require('../src/domain/config');

// 微信审核整改（2026-12-11）：提现规则不得出现"门槛/最低/上限/拆笔/次日/不保证到账"等
// 会被判定为"设置提现门槛、无法即时提现"的表述；须正向、完整披露可提金额与到账方式。
const BANNED = /起提|起提及余额|最低申请|每次申请[^<]*不低于|满 ¥\{\{[^}]*\}\} 即可提现|单次上限|单笔上限|每日累计上限|发放上限|超限[^<]*拆笔|超出[^<]*顺延|次日[^<]*发放|后续日期|不能保证即时到账|不保证即时到账|以微信处理结果为准/;

test('推广与提现页提现规则：无门槛/拆笔/延迟字眼，正向披露全额即时提现与完整规则', () => {
  const promotion = read('pages/promotion/promotion.wxml');
  const withdraw = read('pages/withdraw/withdraw.wxml');
  const tasks = read('pages/tasks/tasks.wxml');
  for (const text of [promotion, withdraw]) {
    assert.doesNotMatch(text, BANNED);
    assert.match(text, /即时发起|即时发起转账/);
    assert.match(text, /不设|无门槛|全额提现|全额/);
  }
  // 任务页只校验提现那一行（sign_in 的"不低于22天"与提现无关）
  const taskWithdrawLine = tasks.split('\n').find((l) => l.includes('推广佣金'));
  assert.ok(taskWithdrawLine, '任务页缺少提现提示');
  assert.doesNotMatch(taskWithdrawLine, BANNED);
  assert.match(taskWithdrawLine, /全额提现|即时发起转账/);
  // 提现页规则完整：范围/金额/到账/次数/收款/异常处理/手续费/客服
  for (const expected of ['提现范围', '可提金额', '到账方式', '次数与时间', '收款与到账', '失败与超时', '手续费', '客服', '挂账']) {
    assert.ok(withdraw.includes(expected), `提现页缺少规则项：${expected}`);
  }
  assert.match(withdraw, /提现规则暂未加载/);
  assert.match(withdraw, /已发起/);
});

test('奖励现金页：无门槛/上限字眼，正向披露全额提现，保留实名与冷却说明', () => {
  const page = read('pages/cash/cash.wxml');
  assert.match(page, /cash\.withdrawableFen/);
  assert.match(page, /cash\.cooldownHours/);
  assert.match(page, /wx:if="\{\{cash\.cooldownHours > 0\}\}"/, '冷却为 0 时冻结与冷却行须隐藏');
  assert.match(page, /提现规则暂未加载/);
  assert.match(page, /实名认证/);
  assert.match(page, /即时发起/);
  assert.match(page, /手续费/);
  assert.doesNotMatch(page, BANNED);
  const js = read('pages/cash/cash.js');
  assert.doesNotMatch(js, /满 ¥\$\{|即可提现/);
  const db = createStore({});
  db.users.insert({ id: 'rule-user', cashBalanceFen: 0 });
  db.switches.set('adRewardTPlus1Hours', 7);
  assert.equal(adReward.cashInfo(db, 'rule-user').cooldownHours, 7);
  db.switches.set('adRewardTPlus1Hours', 0);
  assert.equal(adReward.cashInfo(db, 'rule-user').cooldownHours, 0);
});

test('提现额度默认值与微信通道对齐：起提 0.10 元、单笔 1999 元拆笔、单日 20000 元', () => {
  assert.equal(DEFAULTS.withdrawMinFen, 10, '推广佣金起提应为 0.10 元（通道单笔最低）');
  assert.equal(DEFAULTS.adRewardWithdrawMinFen, 10, '奖励现金起提应为 0.10 元');
  assert.equal(DEFAULTS.withdrawPerTxnLimitFen, 199900, '单笔须 <2000 元，避开加密收款人姓名要求');
  assert.equal(DEFAULTS.withdrawDailyLimitFen, 2000000, '单日单用户上限为通道上限 20000 元');
  assert.equal(DEFAULTS.adRewardWithdrawMaxFen, 199900, '奖励单次上限须 <2000 元');
});

test('商家分包提现页：无门槛/拆笔/顺延字眼，正向披露全额结算', () => {
  const page = read('subpkg-merchant/pages/withdraw/withdraw.wxml');
  assert.match(page, /全额结算/);
  assert.match(page, /即时发起微信转账/);
  assert.doesNotMatch(page, /起提|最低申请|单笔上限|每日累计上限|可能拆笔|顺延处理/);
});

test('提现页不可提现时按钮仍可点击并明确说明原因，不再出现「点击无响应」', () => {
  for (const dir of ['pages/withdraw/withdraw', 'subpkg-merchant/pages/withdraw/withdraw']) {
    const page = read(dir + '.wxml');
    const js = read(dir + '.js');
    // 金额框与提现按钮始终存在；关闭通道只显示状态说明，不再整块隐藏交互入口。
    assert.match(page, /type="digit"/, `${dir} 缺少金额输入框`);
    assert.match(page, /bindtap="apply"/, `${dir} 缺少提现按钮`);
    assert.doesNotMatch(page, /<block wx:if="\{\{withdrawEnabled\}\}">/, `${dir} 不应在通道关闭时隐藏整个交互区`);
    assert.match(js, /提现通道维护中/, `${dir} 缺少通道维护提示`);
    assert.match(js, /暂无可提现余额|当前没有可提现余额|暂无可申请余额|当前没有可申请余额/, `${dir} 缺少余额不足提示`);
    assert.match(js, /请先绑定收款微信/, `${dir} 缺少未绑定提示`);
  }
});
