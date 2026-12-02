'use strict';
// 商户订单号与内部订单 ID 分离。生成后先落盘，再请求微信，失败重试复用同一值。
const crypto = require('node:crypto');
const VALID = /^[A-Za-z0-9_\-|*]{6,32}$/;
function valid(value) { return typeof value === 'string' && VALID.test(value); }
function generate(db) {
  for (let i = 0; i < 10; i++) {
    const candidate = 'B' + crypto.randomBytes(15).toString('hex');
    if (!db.orders.get(candidate) && !db.orders.where((o) => o.wxTradeNo === candidate).length) return candidate;
  }
  throw new Error('生成商户订单号失败，请重试');
}
function ensure(db, order) {
  if (order.wxTradeNo) {
    if (!valid(order.wxTradeNo)) throw new Error('商户订单号无效，请联系平台核对');
    const found = find(db, order.wxTradeNo);
    if (!found || String(found.id) !== String(order.id)) throw new Error('商户订单号映射冲突，请联系平台核对');
    return order.wxTradeNo;
  }
  // 历史订单可能已经在微信创建，不得更换其有效订单号。
  if (valid(String(order.id))) {
    const found = find(db, String(order.id));
    if (!found || String(found.id) !== String(order.id)) throw new Error('商户订单号映射冲突，请联系平台核对');
    return String(order.id);
  }
  // 发生过真实预下单或入账的旧单禁止自动换号，须人工对账。
  if (order.payProvider === 'wxpay' || order.wxTransactionId || order.paidAt || order.status !== 'pending_pay') {
    throw new Error('历史订单支付状态需人工核对，不能自动更换商户订单号');
  }
  const no = generate(db);
  db.orders.update(order.id, { wxTradeNo: no });
  return no;
}
function find(db, tradeNo) {
  if (typeof tradeNo !== 'string' || !tradeNo) return null;
  const matches = db.orders.where((o) => o.wxTradeNo === tradeNo);
  const legacy = db.orders.get(tradeNo);
  if (legacy && (!legacy.wxTradeNo || legacy.wxTradeNo === tradeNo) && !matches.some((o) => o.id === legacy.id)) matches.push(legacy);
  if (matches.length > 1) throw new Error('商户订单号映射冲突，请人工核对');
  return matches[0] || null;
}
module.exports = { valid, generate, ensure, find };
