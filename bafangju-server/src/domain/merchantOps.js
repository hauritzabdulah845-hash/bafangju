'use strict';
/**
 * 商家运营治理（Phase 2）：健康度、异常工单、巡店/整改记录、运营看板。
 *
 * 边界：
 * - 只处理运营协同，不改余额、订单、分佣、结算和审核状态机；
 * - 所有入口都复用 adminUsers.canAccessMerchant 做行级数据范围校验；
 * - 工单/巡店均写审计，异常队列本身仍只提醒、不自动处罚。
 */
const adminUsers = require('./adminUsers');
const { merchantHealth, licenseStateOf, merchantGroupOf } = require('./merchant');
const { audit } = require('../store');

const WORK_ORDER_STATUS = ['open', 'in_progress', 'resolved', 'closed'];
const WORK_ORDER_LEVELS = ['danger', 'warn', 'info'];
const INSPECTION_RESULTS = ['pass', 'issue', 'rectification'];
const DAY_MS = 24 * 3600 * 1000;

const STATUS_TEXT = {
  open: '待处理',
  in_progress: '处理中',
  resolved: '已解决',
  closed: '已关闭',
};

function clean(v, max = 200) {
  return String(v == null ? '' : v).trim().slice(0, max);
}

function dateOnly(v, fieldName = '日期') {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error(`${fieldName}格式应为 YYYY-MM-DD`);
  const t = Date.parse(`${s}T00:00:00Z`);
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== s) {
    throw new Error(`${fieldName}不是有效日期`);
  }
  return s;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function actorName(actor) {
  return (actor && (actor.username || actor.name)) || 'admin';
}

function assertMerchant(db, scope, merchantId) {
  const m = db.merchants.get(String(merchantId || ''));
  if (!m) throw new Error('商家不存在');
  if (!adminUsers.canAccessMerchant(scope, m)) {
    const e = new Error('无权操作该商家数据');
    e.status = 403;
    throw e;
  }
  return m;
}

function findAssignee(db, idOrName) {
  const key = clean(idOrName, 64);
  if (!key || key === '__none') return null;
  return db.adminUsers.where((u) => u.uid === key)[0] || db.adminUsers.get(key) || null;
}

/**
 * 校验工单负责人：必须启用、有商家模块权限，并且其自身数据范围覆盖该商家。
 * 这样不会把工单派给一个登录后也看不到该商家的账号。
 */
function assigneeSnapshot(db, merchant, ownerAdminId, actor, { useFallback = false } = {}) {
  let u = null;
  if (ownerAdminId !== undefined) {
    if (!ownerAdminId || ownerAdminId === '__none') return { ownerAdminId: '', ownerName: '' };
    u = findAssignee(db, ownerAdminId);
    if (!u) throw new Error('工单负责人不存在');
  } else if (useFallback) {
    u = findAssignee(db, merchant.ownerAdminId);
    if ((!u || u.enabled === false || !(u.permissions || []).includes('merchants'))
      && actor && actor.role !== 'super') {
      u = findAssignee(db, actor.uid);
    }
  }
  if (!u) return { ownerAdminId: '', ownerName: '' };
  if (u.enabled === false) throw new Error('工单负责人账号已停用');
  if (!(u.permissions || []).includes('merchants')) throw new Error('工单负责人缺少「商家管理」权限');
  adminUsers.ensureUid(db, u);
  const scope = adminUsers.scopeOf(u);
  const ok = adminUsers.canAccessMerchant({
    role: 'admin', uid: u.uid, merchantScope: scope.merchantScope, merchantRegions: scope.merchantRegions,
  }, merchant);
  if (!ok) throw new Error('工单负责人不在该商家的数据范围内');
  return { ownerAdminId: u.uid, ownerName: u.note || u.username || u.uid };
}

function workOrderView(db, w) {
  const m = db.merchants.get(w.merchantId);
  return {
    id: w.id,
    merchantId: w.merchantId,
    merchantName: (m && m.name) || w.merchantName || '',
    region: (m && m.region) || '',
    kind: w.kind || 'manual',
    title: w.title || '',
    detail: w.detail || '',
    level: w.level || 'warn',
    status: w.status || 'open',
    statusText: STATUS_TEXT[w.status] || w.status,
    source: w.source || 'manual',
    ownerAdminId: w.ownerAdminId || '',
    ownerName: w.ownerName || '',
    dueAt: w.dueAt || '',
    overdue: !!w.dueAt && ['open', 'in_progress'].includes(w.status) && w.dueAt < today(),
    resolution: w.resolution || '',
    createdAt: w.createdAt || null,
    createdBy: w.createdBy || '',
    updatedAt: w.updatedAt || null,
    resolvedAt: w.resolvedAt || null,
    resolvedBy: w.resolvedBy || '',
    history: Array.isArray(w.history) ? w.history.slice(-20) : [],
  };
}

function findOpenWorkOrder(db, merchantId, kind) {
  return db.merchantWorkOrders.where((w) => String(w.merchantId) === String(merchantId)
    && w.kind === kind && ['open', 'in_progress'].includes(w.status))[0] || null;
}

function createWorkOrder(db, {
  merchantId, kind = 'manual', title = '', detail = '', level = 'warn',
  source = 'manual', ownerAdminId, dueAt = '', actor = null,
} = {}) {
  const m = assertMerchant(db, actor, merchantId);
  const k = clean(kind, 40) || 'manual';
  const dup = findOpenWorkOrder(db, m.id, k);
  if (dup) throw new Error(`该商家已有未完结的同类型工单（${dup.id}），请先处理或关闭`);
  const lv = WORK_ORDER_LEVELS.includes(level) ? level : 'warn';
  const src = ['exception', 'manual', 'inspection'].includes(source) ? source : 'manual';
  const assignee = assigneeSnapshot(db, m, ownerAdminId, actor, { useFallback: true });
  const now = new Date().toISOString();
  const row = db.merchantWorkOrders.insert({
    merchantId: m.id,
    merchantName: m.name,
    kind: k,
    title: clean(title, 120) || '商家异常处理',
    detail: clean(detail, 800),
    level: lv,
    status: 'open',
    source: src,
    ownerAdminId: assignee.ownerAdminId,
    ownerName: assignee.ownerName,
    dueAt: dateOnly(dueAt, '截止日期'),
    createdAt: now,
    createdBy: actorName(actor),
    updatedAt: now,
    history: [{ ts: now, by: actorName(actor), action: 'create', note: clean(title, 120) }],
  });
  audit(db, actorName(actor), 'merchant.workorder_create', {
    workOrderId: row.id, merchantId: m.id, kind: k, level: lv,
    ownerAdminId: row.ownerAdminId || null, dueAt: row.dueAt || null, source: src,
  });
  return workOrderView(db, row);
}

function listWorkOrders(db, {
  scope = null, status = '', merchantId = '', owner = '', page = 1, pageSize = 20, limit = 0,
} = {}) {
  const merchants = new Map();
  for (const m of db.merchants.all()) {
    if (adminUsers.canAccessMerchant(scope, m)) merchants.set(String(m.id), m);
  }
  if (merchantId && !merchants.has(String(merchantId))) {
    const e = new Error('无权查看该商家工单');
    e.status = 403;
    throw e;
  }
  let rows = db.merchantWorkOrders.all().filter((w) => merchants.has(String(w.merchantId)));
  if (merchantId) rows = rows.filter((w) => String(w.merchantId) === String(merchantId));
  if (owner === '__none') rows = rows.filter((w) => !w.ownerAdminId);
  else if (owner) rows = rows.filter((w) => String(w.ownerAdminId || '') === String(owner));

  const counts = { open: 0, in_progress: 0, resolved: 0, closed: 0, overdue: 0, total: rows.length };
  for (const w of rows) {
    if (counts[w.status] !== undefined) counts[w.status] += 1;
    if (w.dueAt && ['open', 'in_progress'].includes(w.status) && w.dueAt < today()) counts.overdue += 1;
  }
  if (status) {
    if (!WORK_ORDER_STATUS.includes(status)) throw new Error('工单状态非法');
    rows = rows.filter((w) => w.status === status);
  }
  const weight = { open: 0, in_progress: 1, resolved: 2, closed: 3 };
  rows = rows.slice().sort((a, b) => (weight[a.status] - weight[b.status])
    || String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const ps = Math.min(Math.max(Number(limit) || Number(pageSize) || 20, 1), 100);
  const pg = Math.max(Number(page) || 1, 1);
  const total = rows.length;
  return {
    list: rows.slice((pg - 1) * ps, pg * ps).map((w) => workOrderView(db, w)),
    total,
    page: pg,
    pageSize: ps,
    counts,
  };
}

function getWorkOrder(db, id) {
  return db.merchantWorkOrders.get(String(id || ''));
}

function updateWorkOrder(db, {
  workOrderId, status, ownerAdminId, dueAt, note = '', resolution, actor = null,
} = {}) {
  const w = getWorkOrder(db, workOrderId);
  if (!w) throw new Error('工单不存在');
  const m = assertMerchant(db, actor, w.merchantId);
  const now = new Date().toISOString();
  const patch = { updatedAt: now };
  const changes = [];

  if (status !== undefined && status !== w.status) {
    if (!WORK_ORDER_STATUS.includes(status)) throw new Error('工单状态非法');
    const allowed = {
      open: ['in_progress', 'resolved', 'closed'],
      in_progress: ['open', 'resolved', 'closed'],
      resolved: ['in_progress', 'closed'],
      closed: ['in_progress'],
    };
    if (!(allowed[w.status] || []).includes(status)) {
      throw new Error(`工单不能从「${STATUS_TEXT[w.status]}」变为「${STATUS_TEXT[status]}」`);
    }
    patch.status = status;
    changes.push(`状态 ${w.status} → ${status}`);
  }

  const finalStatus = patch.status || w.status;
  if (resolution !== undefined) patch.resolution = clean(resolution, 800);
  if (['resolved', 'closed'].includes(finalStatus) && !(patch.resolution || w.resolution)) {
    throw new Error('解决或关闭工单必须填写处理结果');
  }

  if (ownerAdminId !== undefined) {
    const assignee = assigneeSnapshot(db, m, ownerAdminId, actor);
    patch.ownerAdminId = assignee.ownerAdminId;
    patch.ownerName = assignee.ownerName;
    changes.push(`负责人 → ${assignee.ownerName || '未分配'}`);
  }
  if (dueAt !== undefined) {
    patch.dueAt = dateOnly(dueAt, '截止日期');
    changes.push(`截止日 → ${patch.dueAt || '未设置'}`);
  }
  if (['resolved', 'closed'].includes(finalStatus) && !w.resolvedAt) {
    patch.resolvedAt = now;
    patch.resolvedBy = actorName(actor);
  }
  if (['open', 'in_progress'].includes(finalStatus) && w.resolvedAt) {
    patch.resolvedAt = null;
    patch.resolvedBy = '';
  }

  const history = Array.isArray(w.history) ? w.history.slice(-49) : [];
  history.push({
    ts: now,
    by: actorName(actor),
    action: patch.status ? 'status' : 'update',
    from: w.status,
    to: finalStatus,
    note: clean(note, 300) || changes.join('；'),
  });
  patch.history = history;
  db.merchantWorkOrders.update(w.id, patch);
  audit(db, actorName(actor), 'merchant.workorder_update', {
    workOrderId: w.id,
    merchantId: w.merchantId,
    from: w.status,
    to: finalStatus,
    ownerAdminId: patch.ownerAdminId !== undefined ? patch.ownerAdminId : w.ownerAdminId,
    note: clean(note, 300) || null,
  });
  return workOrderView(db, db.merchantWorkOrders.get(w.id));
}

function createInspection(db, {
  merchantId, result = 'pass', summary = '', note = '', nextInspectAt = '',
  rectificationDueAt = '', actor = null,
} = {}) {
  const m = assertMerchant(db, actor, merchantId);
  if (!INSPECTION_RESULTS.includes(result)) throw new Error('巡店结果只能为 pass/issue/rectification');
  const sum = clean(summary, 200);
  if (!sum) throw new Error('请填写巡店摘要');
  const now = new Date().toISOString();
  const row = db.merchantInspections.insert({
    merchantId: m.id,
    merchantName: m.name,
    result,
    summary: sum,
    note: clean(note, 1000),
    nextInspectAt: dateOnly(nextInspectAt, '下次巡店日期'),
    rectificationDueAt: dateOnly(rectificationDueAt, '整改截止日期'),
    createdAt: now,
    createdBy: actorName(actor),
  });
  audit(db, actorName(actor), 'merchant.inspection_create', {
    inspectionId: row.id, merchantId: m.id, result,
    nextInspectAt: row.nextInspectAt || null, rectificationDueAt: row.rectificationDueAt || null,
  });

  let workOrder = null;
  if (result !== 'pass') {
    const exist = findOpenWorkOrder(db, m.id, 'inspection');
    if (exist) {
      workOrder = workOrderView(db, exist);
    } else {
      workOrder = createWorkOrder(db, {
        merchantId: m.id,
        kind: 'inspection',
        title: `巡店整改：${sum}`,
        detail: row.note,
        level: result === 'rectification' ? 'danger' : 'warn',
        source: 'inspection',
        dueAt: row.rectificationDueAt || row.nextInspectAt || '',
        actor,
      });
    }
  }
  return { inspection: row, workOrder };
}

function listInspections(db, { scope = null, merchantId = '', limit = 20 } = {}) {
  if (merchantId) assertMerchant(db, scope, merchantId);
  const allowed = new Set(db.merchants.all()
    .filter((m) => adminUsers.canAccessMerchant(scope, m))
    .map((m) => String(m.id)));
  const lim = Math.min(Math.max(Number(limit) || 20, 1), 100);
  const rows = db.merchantInspections.all()
    .filter((x) => allowed.has(String(x.merchantId)))
    .filter((x) => !merchantId || String(x.merchantId) === String(merchantId))
    .slice()
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return { total: rows.length, list: rows.slice(0, lim) };
}

/** 运营看板：按当前数据范围聚合，不触碰资金口径 */
function merchantDashboard(db, { scope = null, now = Date.now() } = {}) {
  const rows = db.merchants.all().filter((m) => adminUsers.canAccessMerchant(scope, m));
  const health = { A: 0, B: 0, C: 0, D: 0 };
  let healthSum = 0;
  const regionMap = new Map();
  const ownerMap = new Map();
  const merchantIds = new Set();

  for (const m of rows) {
    merchantIds.add(String(m.id));
    const h = merchantHealth(m, now);
    health[h.grade] += 1;
    healthSum += h.score;
    const region = m.region || '未分区';
    if (!regionMap.has(region)) {
      regionMap.set(region, { region, count: 0, active: 0, risk: 0, licenseExpired: 0, healthSum: 0 });
    }
    const r = regionMap.get(region);
    r.count += 1;
    if (m.status === 'active') r.active += 1;
    if ((m.riskLevel || 'normal') !== 'normal') r.risk += 1;
    if (licenseStateOf(m, now) === 'expired') r.licenseExpired += 1;
    r.healthSum += h.score;

    const ownerId = m.ownerAdminId || '__none';
    if (!ownerMap.has(ownerId)) {
      ownerMap.set(ownerId, {
        ownerAdminId: ownerId,
        ownerName: m.ownerName || (ownerId === '__none' ? '未分配' : ownerId),
        count: 0,
        healthSum: 0,
        openWorkOrders: 0,
        overdueWorkOrders: 0,
      });
    }
    const o = ownerMap.get(ownerId);
    o.count += 1;
    o.healthSum += h.score;
  }

  const workOrders = { open: 0, inProgress: 0, overdue: 0, resolved7d: 0 };
  for (const w of db.merchantWorkOrders.all()) {
    if (!merchantIds.has(String(w.merchantId))) continue;
    if (w.status === 'open') workOrders.open += 1;
    if (w.status === 'in_progress') workOrders.inProgress += 1;
    const overdue = !!w.dueAt && ['open', 'in_progress'].includes(w.status) && w.dueAt < today();
    if (overdue) workOrders.overdue += 1;
    if (w.resolvedAt && now - Date.parse(w.resolvedAt) <= 7 * DAY_MS) workOrders.resolved7d += 1;
    const owner = ownerMap.get(w.ownerAdminId || '__none');
    if (owner && ['open', 'in_progress'].includes(w.status)) {
      owner.openWorkOrders += 1;
      if (overdue) owner.overdueWorkOrders += 1;
    }
  }

  const avg = (sum, n) => (n ? Math.round(sum / n) : 0);
  return {
    totals: {
      merchants: rows.length,
      active: rows.filter((m) => m.status === 'active').length,
      disabled: rows.filter((m) => m.status === 'disabled').length,
      unassigned: rows.filter((m) => !m.ownerAdminId).length,
      key: rows.filter((m) => merchantGroupOf(m) === 'key').length,
      risk: rows.filter((m) => merchantGroupOf(m) === 'risk').length,
      licenseExpiring: rows.filter((m) => licenseStateOf(m, now) === 'expiring').length,
      licenseExpired: rows.filter((m) => licenseStateOf(m, now) === 'expired').length,
      healthAvg: avg(healthSum, rows.length),
    },
    health,
    workOrders,
    regions: [...regionMap.values()].map((r) => ({
      region: r.region,
      count: r.count,
      active: r.active,
      risk: r.risk,
      licenseExpired: r.licenseExpired,
      avgHealth: avg(r.healthSum, r.count),
    })).sort((a, b) => b.count - a.count || a.region.localeCompare(b.region, 'zh-CN')),
    owners: [...ownerMap.values()].map((o) => ({
      ownerAdminId: o.ownerAdminId,
      ownerName: o.ownerName,
      count: o.count,
      avgHealth: avg(o.healthSum, o.count),
      openWorkOrders: o.openWorkOrders,
      overdueWorkOrders: o.overdueWorkOrders,
    })).sort((a, b) => b.count - a.count || a.ownerName.localeCompare(b.ownerName, 'zh-CN')),
  };
}

module.exports = {
  WORK_ORDER_STATUS,
  WORK_ORDER_LEVELS,
  INSPECTION_RESULTS,
  STATUS_TEXT,
  createWorkOrder,
  listWorkOrders,
  getWorkOrder,
  updateWorkOrder,
  createInspection,
  listInspections,
  merchantDashboard,
};