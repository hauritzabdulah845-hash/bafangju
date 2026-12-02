'use strict';
const { audit } = require('../store');

// 归档仅影响后台列表，不改变订单、账务或用户可见性。售后/退款有风险时自动回到日常列表。
function canArchive(order, anomalies) {
  return ['done', 'cancelled', 'refunded', 'closed', 'expired'].includes(order.status)
    && order.afterSaleStatus !== 'applying' && !order.refundPending
    && !['PROCESSING', 'ABNORMAL', 'CLOSED', 'FAILED'].includes(order.refundStatus)
    && !anomalies.has(String(order.id));
}
function anomalyIds(db) {
  return new Set(db.refundAnomalies.where((a) => a.status === 'open').map((a) => String(a.orderId)));
}
function isArchived(order, anomalies) { return !!order.adminArchivedAt && canArchive(order, anomalies); }
function change(db, { orderIds, action, reason, operator }) {
  if (!Array.isArray(orderIds) || !orderIds.length || orderIds.length > 200 || orderIds.some((id) => typeof id !== 'string' || !id.trim())) throw new Error('请选择 1 至 200 笔订单');
  const ids = [...new Set(orderIds)];
  if (!['archive', 'restore', 'mark_test', 'unmark_test'].includes(action)) throw new Error('操作无效');
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 200) throw new Error('操作原因必填且不超过 200 字');
  const anomalies = anomalyIds(db);
  const orders = ids.map((id) => {
    const o = db.orders.get(id);
    if (!o) throw new Error(`订单 ${id} 不存在`);
    if (action === 'archive' && !canArchive(o, anomalies)) throw new Error(`订单 ${id} 未结束或存在待处理售后/退款，不能归档`);
    return o;
  });
  const now = new Date().toISOString();
  for (const order of orders) {
    const patch = action === 'archive' ? { adminArchivedAt: now, adminArchivedBy: operator }
      : action === 'restore' ? { adminArchivedAt: null, adminArchivedBy: null }
      : { adminTestOrder: action === 'mark_test' };
    db.orders.update(order.id, patch);
    audit(db, operator, `order.${action}`, { orderId: order.id, reason: reason.trim() });
  }
  return { count: orders.length };
}
module.exports = { canArchive, anomalyIds, isArchived, change };
