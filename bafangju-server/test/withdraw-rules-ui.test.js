'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '../../bafangju-miniprogram-user/pages');
const { createStore } = require('../src/store');
const adReward = require('../src/domain/adReward');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('推广和提现页公开起提、限制、拆笔、收款与异常规则；正向真实表述、无非即时措辞', () => {
  const promotion = read('promotion/promotion.wxml');
  const withdraw = read('withdraw/withdraw.wxml');
  for (const text of [promotion, withdraw]) {
    for (const expected of ['limits.min', 'limits.perTxn', 'limits.daily', '挂账', '未绑定', '提现手续费', '微信商家转账最低限额', '平台无额外门槛', '拆笔同日发放', '确认收款后到账零钱']) assert.ok(text.includes(expected), `缺少 ${expected}`);
    assert.doesNotMatch(text, /不能保证即时到账|不保证即时到账|后续日期|可能无法立即到账|以微信处理结果为准|每次申请[^<]*不低于/);
    assert.match(text, /提现规则暂未加载/);
  }
  assert.match(withdraw, /已发起/);
  const tasks = read('tasks/tasks.wxml');
  assert.match(tasks, /确认收款后到账零钱/);
  assert.doesNotMatch(tasks, /不能保证即时到账|不保证即时到账|后续日期|可能无法立即到账|以微信处理结果为准|每次申请[^<]*不低于/);
});

test('奖励现金页显示真实可提现金额、实名和实际冷却配置，并区分规则加载失败', () => {
  const page = read('cash/cash.wxml');
  assert.match(page, /cash\.withdrawableFen/);
  assert.match(page, /cash\.cooldownHours/);
  assert.match(page, /提现规则暂未加载/);
  assert.match(page, /实名认证/);
  assert.match(page, /微信商家转账最低限额/);
  assert.match(page, /平台无额外门槛/);
  assert.match(page, /确认收款后到账零钱/);
  assert.doesNotMatch(page, /不能保证即时到账|不保证即时到账|后续日期|可能无法立即到账|以微信处理结果为准/);
  const db = createStore({});
  db.users.insert({ id: 'rule-user', cashBalanceFen: 0 });
  db.switches.set('adRewardTPlus1Hours', 7);
  assert.equal(adReward.cashInfo(db, 'rule-user').cooldownHours, 7);
  db.switches.set('adRewardTPlus1Hours', 0);
  assert.equal(adReward.cashInfo(db, 'rule-user').cooldownHours, 0);
});
