#!/usr/bin/env node
/**
 * 商家货款结算回填（提审根因修复 2026-12-07 的上线补记）：
 * 商家结算功能上线前已完成的订单，商家货款从未记入商家收益账户。
 * 本脚本按同一口径（实付 − 已分分佣）为这些已完成订单补记。
 *
 * 用法（服务器本地，默认只报告不写库）：
 *   node tools/settle-merchant-done.js            # 干跑：列出待补记订单与金额
 *   node tools/settle-merchant-done.js --apply    # 写回并留审计（建议停服或低峰执行）
 * 可选参数：--db=路径（默认 env BAFANGJU_DB_PATH，再退到 <项目>/data/bafangju.db）
 *
 * 安全：只处理 status='done' 且未结算（无 merchantSettledAt）的 WX_PAY 订单；
 * 结算函数本身幂等，重复执行不会重复入账。
 */
const fs = require('fs');
const path = require('path');

const APP = path.resolve(__dirname, '..');
const arg = (name) => {
  const hit = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : '';
};
const apply = process.argv.slice(2).includes('--apply');

const dbPath = arg('db') || process.env.BAFANGJU_DB_PATH || path.join(APP, 'data', 'bafangju.db');
if (!fs.existsSync(dbPath)) {
  console.error(`找不到数据库：${dbPath}\n可用 --db=路径 指定。`);
  process.exit(1);
}

const { createStore } = require(path.join(APP, 'src', 'store'));
const commission = require(path.join(APP, 'src', 'domain', 'commission'));
const db = createStore({ sqlitePath: dbPath });

const pending = db.orders.where((o) => o.status === 'done' && o.payType === 'WX_PAY'
  && Number(o.paidFen) > 0 && !o.merchantSettledAt);
if (pending.length === 0) {
  console.log('无待补记的已完成订单。');
  process.exit(0);
}

let total = 0;
for (const order of pending) {
  const share = commission.merchantShareOf(db, order);
  total += share;
  console.log(`订单 ${order.id} 商家 ${order.merchantId} 实付 ${order.paidFen} 分 → 商家应得 ${share} 分`);
}
console.log(`共 ${pending.length} 单，合计 ${total} 分（¥${(total / 100).toFixed(2)}）`);
if (!apply) {
  console.log('干跑模式，未写库。确认后加 --apply 执行。');
  process.exit(0);
}
let settled = 0;
let settledFen = 0;
for (const order of pending) {
  const r = commission.settleMerchantOrder(db, order.id);
  if (!r.replay) { settled += 1; settledFen += r.fen; }
}
console.log(`已补记 ${settled} 单，合计 ${settledFen} 分。`);
