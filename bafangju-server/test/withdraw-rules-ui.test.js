'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '../../bafangju-miniprogram-user/pages');
const { createStore } = require('../src/store');
const adReward = require('../src/domain/adReward');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('推广和提现页公开起提、限制、拆笔、收款与异常规则；不保证即时到账', () => {
  const promotion = read('promotion/promotion.wxml');
  const withdraw = read('withdraw/withdraw.wxml');
  for (const text of [promotion, withdraw]) {
    for (const expected of ['limits.min', 'limits.perTxn', 'limits.daily', '挂账', '未绑定', '提现手续费', '微信处理结果']) assert.ok(text.includes(expected), `缺少 ${expected}`);
    assert.doesNotMatch(text, /微信零钱最低限额|无额外门槛|确认后实时到账/);
    assert.match(text, /提现规则暂未加载/);
  }
  assert.match(withdraw, /已发起/);
  assert.doesNotMatch(read('tasks/tasks.wxml'), /微信零钱最低限额|确认收款后实时到账/);
});

test('奖励现金页显示真实可提现金额、实名和实际冷却配置，并区分规则加载失败', () => {
  const page = read('cash/cash.wxml');
  assert.match(page, /cash\.withdrawableFen/);
  assert.match(page, /cash\.cooldownHours/);
  assert.match(page, /提现规则暂未加载/);
  assert.match(page, /实名认证/);
  assert.doesNotMatch(page, /微信零钱最低限额|无额外门槛|确认后实时到账/);
  const db = createStore({});
  db.users.insert({ id: 'rule-user', cashBalanceFen: 0 });
  db.switches.set('adRewardTPlus1Hours', 7);
  assert.equal(adReward.cashInfo(db, 'rule-user').cooldownHours, 7);
  db.switches.set('adRewardTPlus1Hours', 0);
  assert.equal(adReward.cashInfo(db, 'rule-user').cooldownHours, 0);
});
