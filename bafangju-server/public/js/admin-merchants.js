// admin-merchants.js —— 商家管理（入驻审核 / 分页检索 / 运营档案 / 数据范围 / 结算 / 联盟服务单）
// ==================== 商家管理 ====================
let MERCHANT_CACHE = [];
let MERCHANT_META = { regions: [], categories: [], tags: [], owners: [] };
let MERCHANT_PAGE = { page: 1, pageSize: 20, total: 0, summary: {} };
let MERCHANT_IMPORT_CREDENTIALS = [];
let MD_CURRENT_ID = '';
let MD_DETAIL = null;
let WORK_ORDER_PAGE = { page: 1, pageSize: 10, total: 0, counts: {} };
const MERCHANT_RISK = {
  normal: ['正常', 'green'],
  watch: ['关注', 'orange'],
  rectification: ['限期整改', 'danger'],
};
const LICENSE_TEXT = {
  valid: ['资质正常', 'green'],
  expiring: ['即将到期', 'orange'],
  expired: ['资质过期', 'danger'],
  missing: ['资质未登记', 'orange'],
};
const MERCHANT_GROUP = {
  normal: ['普通', ''],
  key: ['重点', 'blue'],
  risk: ['风险', 'danger'],
};
const HEALTH_GRADE = {
  A: ['A 健康', 'green'],
  B: ['B 良好', 'blue'],
  C: ['C 关注', 'orange'],
  D: ['D 风险', 'danger'],
};
const MERCHANT_EXCEPTION_LABELS = {
  licenseExpired: '资质已过期', licenseExpiring: '30 天内到期', licenseMissing: '资质未登记',
  noLocation: '缺少坐标', unassigned: '未分配负责人', ownerInvalid: '负责人异常',
  initialPassword: '未改初始密码', inactive30d: '30 天未登录', riskWatch: '风险关注',
  riskRectification: '限期整改', healthLow: '健康度低', disabled: '已停用',
};
const WORK_ORDER_STATUS = {
  open: ['待处理', 'orange'],
  in_progress: ['处理中', 'blue'],
  resolved: ['已解决', 'green'],
  closed: ['已关闭', ''],
};

function fillMerchantSelect(id, values, placeholder, labelFn) {
  const el = document.getElementById(id);
  if (!el) return;
  const cur = el.value;
  el.innerHTML = `<option value="">${escHtml(placeholder)}</option>` + (values || []).map((v) => {
    const value = typeof v === 'object' ? v.id : v;
    const label = labelFn ? labelFn(v) : (typeof v === 'object' ? v.name : v);
    return `<option value="${escHtml(value)}">${escHtml(label)}</option>`;
  }).join('');
  if ([...el.options].some((o) => o.value === cur)) el.value = cur;
}

function fillMerchantDatalist(id, values) {
  const el = document.getElementById(id);
  if (!el) return;
  el.innerHTML = (values || []).map((v) => `<option value="${escHtml(v)}"></option>`).join('');
}

async function loadMerchantMeta() {
  try {
    const d = await authed('/api/admin/merchants/meta').then((r) => r.json());
    if (d.error) return;
    MERCHANT_META = d;
    fillMerchantSelect('mfRegion', d.regions || [], '全部区域');
    fillMerchantSelect('mfCategory', d.categories || [], '全部类目');
    fillMerchantSelect('mfTag', d.tags || [], '全部标签');
    fillMerchantSelect('mfOwner', [{ id: '__none', name: '未分配负责人' }, ...(d.owners || [])], '全部负责人', (o) => o.name);
    fillMerchantDatalist('mchRegionList', d.regions || []);
    fillMerchantDatalist('mchCategoryList', d.categories || []);
    fillMerchantSelect('mchOwner', d.owners || [], '暂不分配');
    fillMerchantSelect('batchOwner', d.owners || [], '不调整负责人');
    const ownerSel = document.getElementById('mchOwner');
    if (ownerSel) ownerSel.disabled = typeof MY !== 'undefined' && MY.role !== 'super';
  } catch (e) { /* 筛选项失败不阻塞列表 */ }
}

function merchantQueryParams(includePage = true) {
  const val = (id) => (document.getElementById(id) || {}).value || '';
  const p = new URLSearchParams();
  p.set('paged', '1');
  if (includePage) {
    p.set('page', String(MERCHANT_PAGE.page || 1));
    p.set('pageSize', String(MERCHANT_PAGE.pageSize || 20));
  }
  const map = {
    q: val('mfKeyword').trim(), status: val('mfStatus'), region: val('mfRegion'),
    category: val('mfCategory'), owner: val('mfOwner'), tag: val('mfTag'),
    risk: val('mfRisk'), license: val('mfLicense'), group: val('mfGroup'),
    health: val('mfHealth'), sort: val('mfSort') || 'createdAt_desc',
  };
  for (const [k, v] of Object.entries(map)) if (v) p.set(k, v);
  return p;
}

async function loadEntryApps() {
  // authed() 返回 fetch 的 Response，必须先解析 JSON
  const list = await authed('/api/admin/merchant-applications').then((r) => r.json());
  const ST = { pending_review: ['待审核', 'blue'], approved: ['已通过', 'green'], rejected: ['已驳回', 'danger'] };
  document.querySelector('#entryApps tbody').innerHTML = list.map((a) => {
    const [txt, cls] = ST[a.status] || [a.status, ''];
    const license = a.licenseImgUrl ? `<button class="sm" data-act="viewUpload" data-id="${escHtml(a.licenseImgUrl)}" title="营业执照">照</button>` : '<span class="muted">—</span>';
    const shop = a.shopImgUrl ? `<button class="sm ghost" data-act="viewUpload" data-id="${escHtml(a.shopImgUrl)}" title="门头照">头</button>` : '<span class="muted">—</span>';
    const addrFull = escHtml(a.address || '');
    const addrTag = Number.isFinite(a.lat) && Number.isFinite(a.lng)
      ? '<span class="tag green">已选点</span>' : '<span class="tag orange">未选点</span>';
    const addrCell = `<span title="${addrFull}">${addrFull.length > 26 ? addrFull.slice(0, 26) + '…' : addrFull}</span> ${addrTag}`;
    const personCell = `<b>${escHtml(a.name)}</b><div class="muted" style="font-size:11px">${escHtml(a.contact || '-')} · ${escHtml(a.phone || '-')}</div>`;
    return `<tr>
      <td class="muted">${escHtml(a.appliedAt || '')}</td>
      <td>${personCell}</td>
      <td>${escHtml(a.category)}</td>
      <td style="max-width:200px">${addrCell}</td>
      <td>${license} ${shop}</td>
      <td><span class="tag ${cls}">${txt}</span></td>
      <td>${a.status === 'pending_review' ? `<button class="sm" data-act="reviewEntry" data-id="${escHtml(a.id)}" data-p1="true">通过</button> <button class="sm ghost" data-act="reviewEntry" data-id="${escHtml(a.id)}" data-p1="false">驳回</button>`
        : `${escHtml(a.reviewReason || '')}${a.merchantId ? ' 商家ID: ' + escHtml(a.merchantId) : ''}`}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="7"><div class="empty"><div class="e-icon">🏪</div>暂无申请</div></td></tr>';
}

// 入驻证照查看（P0-3）：证照存私有目录、不经静态路由公开，必须带管理后台会话拉取
async function viewUpload(url) {
  const u = String(url || '');
  if (!u) return toast('文件地址无效', 'err');
  if (u.startsWith('/uploads/')) { window.open(u, '_blank'); return; }
  const name = u.split('/').pop();
  try {
    const r = await authed('/api/admin/uploads/private/' + encodeURIComponent(name));
    if (!r.ok) return toast('查看失败：文件不存在或已清理', 'err');
    const objUrl = URL.createObjectURL(await r.blob());
    const w = window.open(objUrl, '_blank');
    if (!w) { const a = document.createElement('a'); a.href = objUrl; a.target = '_blank'; a.click(); }
    setTimeout(() => URL.revokeObjectURL(objUrl), 60000);
  } catch (e) { toast('查看失败：' + e.message, 'err'); }
}

async function reviewEntry(id, approved) {
  let reason = '';
  if (approved) {
    if (!confirm('确认通过？通过后自动创建商家账号与初始密码。')) return;
  } else {
    reason = prompt('请填写驳回原因（必填）');
    if (!reason) return;
  }
  const r = await post('/api/admin/merchant-applications/review', { applicationId: id, approved, reason });
  if (r.token) {
    showSecret('商家入驻已通过，账号已创建', [
      { label: '商家 ID', value: r.merchant.id },
      { label: '登录账号', value: r.merchant.username },
      { label: '初始密码', value: r.initialPassword },
    ], '请把「登录账号 + 初始密码」通过安全渠道转交商家，并提醒首次登录后立即改密。\n商家登录入口：微信打开「八方聚」小程序 → 底部「我的」→「商家服务」→「商家登录」；商家也可在申请进度查询页看到已通过状态。');
  } else if (r.error) { toast('失败：' + r.error, 'err'); }
  loadEntryApps(); loadMerchants(); loadMerchantMeta(); loadMerchantExceptions(); loadOverview();
}

async function loadMerchants(page) {
  if (page != null) MERCHANT_PAGE.page = page;
  const sizeEl = document.getElementById('mfPageSize');
  if (sizeEl && Number(sizeEl.value)) MERCHANT_PAGE.pageSize = Number(sizeEl.value);
  const tb = document.querySelector('#merchants tbody');
  const batchBar = document.getElementById('merchantBatchBar');
  if (batchBar) batchBar.style.display = (typeof MY !== 'undefined' && MY.role === 'super') ? '' : 'none';
  if (tb) tb.innerHTML = '<tr><td colspan="7"><div class="empty">加载中…</div></td></tr>';
  try {
    const d = await authed('/api/admin/merchants?' + merchantQueryParams(true).toString()).then((r) => r.json());
    if (d.error) { if (tb) tb.innerHTML = `<tr><td colspan="7"><div class="empty">加载失败：${escHtml(d.error)}</div></td></tr>`; return; }
    MERCHANT_CACHE = d.list || [];
    MERCHANT_PAGE = { page: d.page, pageSize: d.pageSize, total: d.total, summary: d.summary || {} };
    renderMerchantSummary();
    renderMerchants();
    renderMerchantPager();
    loadMerchantMeta();
    loadMerchantExceptions();
    loadMerchantDashboard();
  } catch (e) {
    if (tb) tb.innerHTML = `<tr><td colspan="7"><div class="empty">加载失败：${escHtml(e.message)}</div></td></tr>`;
  }
}

function renderMerchantSummary() {
  const el = document.getElementById('merchantSummary');
  if (!el) return;
  const s = MERCHANT_PAGE.summary || {};
  const card = (label, value, note, hot) => `<div class="kpi ${hot ? 'hot' : ''}"><div class="k-label">${label}</div><b>${value}</b><div class="k-note">${note || ''}</div></div>`;
  el.innerHTML = [
    card('可见商家', s.total || 0, `正常 ${s.active || 0} · 停用 ${s.disabled || 0} · 重点 ${s.key || 0}`),
    card('未分配负责人', s.unassigned || 0, '建议尽快分配', (s.unassigned || 0) > 0),
    card('资质风险', (s.licenseExpired || 0) + (s.licenseExpiring || 0) + (s.licenseMissing || 0), `过期 ${s.licenseExpired || 0} · 30 天内 ${s.licenseExpiring || 0} · 未登记 ${s.licenseMissing || 0}`, (s.licenseExpired || 0) > 0),
    card('风险商家', s.risk || 0, '关注 / 限期整改', (s.risk || 0) > 0),
    card('平均健康度', s.healthAvg || 0, `A ${s.healthA || 0} · B ${s.healthB || 0} · C ${s.healthC || 0} · D ${s.healthD || 0}`, (s.healthD || 0) > 0),
  ].join('');
}

function renderMerchants() {
  const tb = document.querySelector('#merchants tbody');
  if (!tb) return;
  tb.innerHTML = MERCHANT_CACHE.map((m) => {
    const [riskTxt, riskCls] = MERCHANT_RISK[m.riskLevel] || MERCHANT_RISK.normal;
    const [licTxt, licCls] = LICENSE_TEXT[m.licenseState] || LICENSE_TEXT.missing;
    const [groupTxt, groupCls] = MERCHANT_GROUP[m.group] || MERCHANT_GROUP.normal;
    const [healthTxt, healthCls] = HEALTH_GRADE[m.healthGrade] || HEALTH_GRADE.C;
    const tags = (m.tags || []).map((t) => `<span class="tag">${escHtml(t)}</span>`).join(' ');
    const region = m.region ? `<span class="tag blue">${escHtml(m.region)}</span>` : '<span class="muted">未分区</span>';
    const owner = m.ownerName ? escHtml(m.ownerName) : '<span class="warn">未分配</span>';
    return `<tr>
      <td><label style="display:flex;gap:6px;align-items:flex-start"><input type="checkbox" class="mch-check" value="${escHtml(m.id)}" style="margin-top:3px"><span><b>${escHtml(m.name)}</b><div class="muted">${escHtml(m.id)}</div><div style="margin-top:3px">${region} ${tags}</div></span></label></td>
      <td>${escHtml(m.username || m.name)}${m.mustChangePassword ? ' <span class="tag orange">初始密码</span>' : ''}</td>
      <td>${escHtml(m.contact || '-')}<div class="muted" style="font-size:11px">负责：${owner}</div></td>
      <td><span class="tag ${m.status === 'active' ? 'green' : 'danger'}">${m.status === 'active' ? '正常' : '已停用'}</span>
        <span class="tag ${groupCls}">${groupTxt}</span>
        ${m.riskLevel !== 'normal' ? `<span class="tag ${riskCls}">${riskTxt}</span>` : ''}
        <div style="margin-top:3px"><span class="tag ${licCls}">${licTxt}</span>
          <span class="tag ${healthCls}" title="健康度 ${m.healthScore}/100">${healthTxt} ${m.healthScore}</span></div>
        ${m.status === 'disabled' && m.statusReason ? `<div class="muted" style="font-size:11px;max-width:150px">${escHtml(m.statusReason)}</div>` : ''}</td>
      <td class="money">${yuan(m.balanceFen)}</td>
      <td>${m.debtFen ? `<span class="warn">${yuan(m.debtFen)}</span>` : '-'}</td>
      <td><button class="sm plain" data-act="showMerchant" data-id="${escHtml(m.id)}">详情</button>
          <button class="sm plain" data-act="editMerchantProfile" data-id="${escHtml(m.id)}">编辑</button>
          <button class="sm ghost" data-act="toggleMerchant" data-id="${escHtml(m.id)}" data-p1="${escHtml(m.status)}">${m.status === 'active' ? '停用' : '启用'}</button>
          <button class="sm ghost" data-act="resetPassword" data-id="${escHtml(m.id)}">重置密码</button></td>
    </tr>`;
  }).join('') || '<tr><td colspan="7"><div class="empty"><div class="e-icon">🏪</div>暂无符合条件的商家</div></td></tr>';
}

function renderMerchantPager() {
  const el = document.getElementById('merchantPager');
  if (!el) return;
  const cur = MERCHANT_PAGE.page || 1;
  const pages = Math.max(1, Math.ceil((MERCHANT_PAGE.total || 0) / (MERCHANT_PAGE.pageSize || 20)));
  const prev = Math.max(1, cur - 1);
  const next = Math.min(pages, cur + 1);
  el.innerHTML = `<span class="muted">共 ${MERCHANT_PAGE.total || 0} 家 · 第 ${cur} / ${pages} 页</span>
    <button class="sm plain" onclick="loadMerchants(${prev})" ${cur <= 1 ? 'disabled' : ''}>上一页</button>
    <button class="sm plain" onclick="loadMerchants(${next})" ${cur >= pages ? 'disabled' : ''}>下一页</button>`;
}

function resetMerchantFilters() {
  ['mfKeyword', 'mfStatus', 'mfRegion', 'mfCategory', 'mfOwner', 'mfTag', 'mfRisk', 'mfLicense', 'mfGroup', 'mfHealth'].forEach((id) => {
    const el = document.getElementById(id); if (el) el.value = '';
  });
  const sort = document.getElementById('mfSort'); if (sort) sort.value = 'createdAt_desc';
  MERCHANT_PAGE.page = 1;
  loadMerchants();
}

function selectedMerchantIds() {
  return [...document.querySelectorAll('#merchants .mch-check:checked')].map((x) => x.value);
}
function toggleAllMerchants(box) {
  document.querySelectorAll('#merchants .mch-check').forEach((x) => { x.checked = !!box.checked; });
}

async function loadMerchantExceptions(type) {
  const q = type ? '?type=' + encodeURIComponent(type) : '';
  const d = await authed('/api/admin/merchants/exceptions' + q).then((r) => r.json()).catch(() => ({ counts: {}, list: [] }));
  const labels = MERCHANT_EXCEPTION_LABELS;
  const counts = d.counts || {};
  const box = document.getElementById('merchantExceptionSummary');
  if (box) {
    box.innerHTML = Object.keys(labels).filter((k) => counts[k]).map((k) =>
      `<button class="sm ${type === k ? '' : 'plain'}" onclick="loadMerchantExceptions('${k}')">${labels[k]} <b>${counts[k]}</b></button>`).join('')
      + (type ? '<button class="sm plain" onclick="loadMerchantExceptions(\'\')">查看全部</button>' : '')
      || '<span class="muted">当前范围内暂无异常</span>';
  }
  const tb = document.querySelector('#merchantExceptions tbody');
  if (tb) {
    tb.innerHTML = (d.list || []).map((x) => {
      const cls = x.level === 'danger' ? 'danger' : x.level === 'warn' ? 'orange' : '';
      const work = x.workOrderId
        ? `<span class="tag blue">工单 ${escHtml(WORK_ORDER_STATUS[x.workOrderStatus]?.[0] || '处理中')}</span>`
        : `<button class="sm plain" data-act="createWorkOrderFromException" data-id="${escHtml(x.merchantId)}" data-p1="${escHtml(x.kind)}" data-p2="${escHtml(x.message)}">生成工单</button>`;
      return `<tr><td><span class="tag ${cls}">${escHtml(labels[x.kind] || x.kind)}</span></td>
        <td><b>${escHtml(x.name)}</b><div class="muted">${escHtml(x.merchantId)}${x.region ? ' · ' + escHtml(x.region) : ''}</div></td>
        <td>${escHtml(x.ownerName || '未分配')}</td><td>${escHtml(x.message)}</td>
        <td><button class="sm plain" data-act="showMerchant" data-id="${escHtml(x.merchantId)}">处理</button> ${work}</td></tr>`;
    }).join('') || '<tr><td colspan="5"><div class="empty">暂无异常，继续保持</div></td></tr>';
  }
}

async function loadMerchantDashboard() {
  const d = await authed('/api/admin/merchants/dashboard').then((r) => r.json()).catch(() => null);
  if (!d || d.error) return;
  const t = d.totals || {};
  const wo = d.workOrders || {};
  const kpi = (label, value, note, hot) => `<div class="kpi ${hot ? 'hot' : ''}"><div class="k-label">${label}</div><b>${value}</b><div class="k-note">${note || ''}</div></div>`;
  const box = document.getElementById('merchantDashboardKpis');
  if (box) {
    box.innerHTML = [
      kpi('平均健康度', t.healthAvg || 0, `A ${d.health?.A || 0} · B ${d.health?.B || 0} · C ${d.health?.C || 0} · D ${d.health?.D || 0}`, (d.health?.D || 0) > 0),
      kpi('待处理工单', (wo.open || 0) + (wo.inProgress || 0), `待处理 ${wo.open || 0} · 处理中 ${wo.inProgress || 0} · 逾期 ${wo.overdue || 0}`, (wo.overdue || 0) > 0),
      kpi('近 7 日解决', wo.resolved7d || 0, '工单闭环记录'),
      kpi('未分配 / 资质过期', `${t.unassigned || 0} / ${t.licenseExpired || 0}`, '建议优先处理', (t.unassigned || 0) + (t.licenseExpired || 0) > 0),
    ].join('');
  }
  const regionTb = document.querySelector('#merchantRegionStats tbody');
  if (regionTb) {
    regionTb.innerHTML = (d.regions || []).map((r) => `<tr><td>${escHtml(r.region)}</td><td>${r.count}</td><td>${r.active}</td><td>${r.risk}</td><td>${r.licenseExpired}</td><td>${r.avgHealth}</td></tr>`).join('')
      || '<tr><td colspan="6"><div class="empty">暂无区域数据</div></td></tr>';
  }
  const ownerTb = document.querySelector('#merchantOwnerStats tbody');
  if (ownerTb) {
    ownerTb.innerHTML = (d.owners || []).map((o) => `<tr><td>${escHtml(o.ownerName)}</td><td>${o.count}</td><td>${o.avgHealth}</td><td>${o.openWorkOrders}</td><td>${o.overdueWorkOrders ? `<span class="warn">${o.overdueWorkOrders}</span>` : '0'}</td></tr>`).join('')
      || '<tr><td colspan="5"><div class="empty">暂无负责人数据</div></td></tr>';
  }
}

async function loadWorkOrders(page) {
  if (page != null) WORK_ORDER_PAGE.page = page;
  const status = (document.getElementById('woStatus') || {}).value || '';
  const p = new URLSearchParams({ page: String(WORK_ORDER_PAGE.page || 1), pageSize: String(WORK_ORDER_PAGE.pageSize || 10) });
  if (status) p.set('status', status);
  const d = await authed('/api/admin/merchants/work-orders?' + p.toString()).then((r) => r.json()).catch(() => null);
  if (!d || d.error) return;
  WORK_ORDER_PAGE = { page: d.page, pageSize: d.pageSize, total: d.total, counts: d.counts || {} };
  const c = d.counts || {};
  const sum = document.getElementById('workOrderSummary');
  if (sum) sum.innerHTML = `<span class="muted">待处理 ${c.open || 0} · 处理中 ${c.in_progress || 0} · 已解决 ${c.resolved || 0} · 已关闭 ${c.closed || 0} · 逾期 <b class="warn">${c.overdue || 0}</b></span>`;
  const tb = document.querySelector('#merchantWorkOrders tbody');
  if (!tb) return;
  tb.innerHTML = (d.list || []).map((w) => {
    const [st, cls] = WORK_ORDER_STATUS[w.status] || [w.status, ''];
    const ops = [];
    if (w.status === 'open') ops.push('<button class="sm plain" data-act="updateWorkOrder" data-id="' + escHtml(w.id) + '" data-p1="in_progress">开始处理</button>');
    if (['open', 'in_progress'].includes(w.status)) {
      ops.push('<button class="sm plain" data-act="updateWorkOrder" data-id="' + escHtml(w.id) + '" data-p1="resolved">解决</button>');
      ops.push('<button class="sm plain" data-act="updateWorkOrder" data-id="' + escHtml(w.id) + '" data-p1="closed">关闭</button>');
    }
    if (w.status === 'resolved') ops.push('<button class="sm plain" data-act="updateWorkOrder" data-id="' + escHtml(w.id) + '" data-p1="closed">关闭</button>');
    if (w.status === 'closed') ops.push('<button class="sm plain" data-act="updateWorkOrder" data-id="' + escHtml(w.id) + '" data-p1="in_progress">重开</button>');
    if (MY.role !== 'super' && !w.ownerAdminId) ops.push('<button class="sm plain" data-act="assignWorkOrderToMe" data-id="' + escHtml(w.id) + '">指派给我</button>');
    return `<tr><td><span class="tag ${cls}">${st}</span>${w.overdue ? ' <span class="tag danger">逾期</span>' : ''}</td>
      <td><b>${escHtml(w.merchantName)}</b><div class="muted">${escHtml(w.merchantId)}${w.region ? ' · ' + escHtml(w.region) : ''}</div></td>
      <td>${escHtml(w.title)}<div class="muted" style="font-size:11px">${escHtml(MERCHANT_EXCEPTION_LABELS[w.kind] || w.kind)} · ${escHtml(w.createdBy || '')}</div></td>
      <td>${escHtml(w.ownerName || '未分配')}</td><td>${escHtml(w.dueAt || '-')}</td><td>${ops.join(' ')}</td></tr>`;
  }).join('') || '<tr><td colspan="6"><div class="empty">暂无工单</div></td></tr>';
  const pager = document.getElementById('workOrderPager');
  if (pager) {
    const pages = Math.max(1, Math.ceil((d.total || 0) / (d.pageSize || 10)));
    const prev = d.page > 1 ? d.page - 1 : 1;
    const next = d.page < pages ? d.page + 1 : pages;
    pager.innerHTML = `<span class="muted">共 ${d.total || 0} 单 · 第 ${d.page} / ${pages} 页</span>
      <button class="sm plain" onclick="loadWorkOrders(${prev})" ${d.page <= 1 ? 'disabled' : ''}>上一页</button>
      <button class="sm plain" onclick="loadWorkOrders(${next})" ${d.page >= pages ? 'disabled' : ''}>下一页</button>`;
  }
}

async function updateWorkOrder(id, status) {
  if (!status) return;
  const body = { workOrderId: id, status };
  if (['resolved', 'closed'].includes(status)) {
    const resolution = prompt('请填写处理结果（必填，解决/关闭后进入工单历史）：', '');
    if (resolution === null) return;
    if (!resolution.trim()) return toast('必须填写处理结果', 'err');
    body.resolution = resolution.trim();
  } else {
    const note = prompt('处理备注（可选）：', '');
    if (note === null) return;
    body.note = note.trim();
  }
  const r = await post('/api/admin/merchants/work-orders/update', body);
  if (r.error) return toast('工单更新失败：' + r.error, 'err');
  toast('工单已更新');
  loadWorkOrders(); loadMerchantExceptions(); loadMerchantDashboard();
}

async function assignWorkOrderToMe(id) {
  const r = await post('/api/admin/merchants/work-orders/update', { workOrderId: id, ownerAdminId: MY.uid });
  if (r.error) return toast('指派失败：' + r.error, 'err');
  toast('已指派给你');
  loadWorkOrders();
}

async function createWorkOrderFromException(merchantId, kind, message) {
  const label = MERCHANT_EXCEPTION_LABELS[kind] || '异常处理';
  const r = await post('/api/admin/merchants/work-orders/create', {
    merchantId, kind, title: `${label}：${message}`, detail: message,
    level: kind === 'licenseExpired' || kind === 'riskRectification' || kind === 'ownerInvalid' ? 'danger' : 'warn',
    source: 'exception',
  });
  if (r.error) return toast('生成工单失败：' + r.error, 'err');
  toast('工单已生成');
  loadMerchantExceptions(); loadWorkOrders(); loadMerchantDashboard();
}

async function createManualWorkOrder() {
  const val = (id) => (document.getElementById(id) || {}).value || '';
  const merchantId = val('woMerchantId').trim();
  const title = val('woTitle').trim();
  if (!merchantId || !title) return toast('请填写商家 ID 和工单标题', 'err');
  const r = await post('/api/admin/merchants/work-orders/create', {
    merchantId, title, detail: val('woDetail').trim(), dueAt: val('woDueAt'), source: 'manual',
  });
  if (r.error) return toast('创建工单失败：' + r.error, 'err');
  toast('工单已创建');
  ['woMerchantId', 'woTitle', 'woDetail'].forEach((id) => { const el = document.getElementById(id); if (el) el.value = ''; });
  loadWorkOrders(); loadMerchantDashboard();
}

async function createInspection(merchantId) {
  const val = (id) => (document.getElementById(id) || {}).value || '';
  const summary = val('insSummary').trim();
  if (!summary) return toast('请填写巡店摘要', 'err');
  const r = await post('/api/admin/merchants/inspections', {
    merchantId, result: val('insResult'), summary, note: val('insNote'),
    nextInspectAt: val('insNext'), rectificationDueAt: val('insDue'),
  });
  if (r.error) return toast('记录失败：' + r.error, 'err');
  toast(r.workOrder ? '巡店已记录，并生成整改工单' : '巡店已记录');
  await showMerchant(merchantId);
  loadWorkOrders(); loadMerchantDashboard();
}

async function showMerchant(id) {
  MD_CURRENT_ID = String(id);
  const drawer = document.getElementById('merchantDrawer');
  document.getElementById('mdTitle').textContent = '商家详情';
  document.getElementById('mdBody').innerHTML = '<div class="empty">加载中…</div>';
  drawer.classList.add('on');
  try {
    const r = await authed('/api/admin/merchants/detail?merchantId=' + encodeURIComponent(id));
    const d = await r.json();
    if (!r.ok || d.error) throw new Error(d.error || '加载失败');
    MD_DETAIL = d;
    renderMerchantDetail(d);
  } catch (e) {
    document.getElementById('mdBody').innerHTML = `<div class="empty">加载失败：${escHtml(e.message)}</div>`;
  }
}

function renderMerchantDetail(d) {
  const m = d.merchant;
  const row = (k, v) => `<div class="kv"><div class="k">${k}</div><div class="v">${v}</div></div>`;
  const lat = Number(m.lat); const lng = Number(m.lng);
  const [riskTxt, riskCls] = MERCHANT_RISK[m.riskLevel] || MERCHANT_RISK.normal;
  const [groupTxt, groupCls] = MERCHANT_GROUP[m.group] || MERCHANT_GROUP.normal;
  const [healthTxt, healthCls] = HEALTH_GRADE[m.healthGrade] || HEALTH_GRADE.C;
  const store = (d.stores || [])[0];
  const factors = (m.health && m.health.factors || []).map((f) =>
    `<span class="tag" title="${escHtml(f.note || '')}">${escHtml(f.label)} ${f.score}/${f.max}</span>`).join(' ');
  const workOrders = (d.workOrders || []).map((w) => {
    const [st, cls] = WORK_ORDER_STATUS[w.status] || [w.status, ''];
    return `<div class="muted" style="margin:4px 0"><span class="tag ${cls}">${st}</span> ${escHtml(w.title)}${w.dueAt ? ` · 截止 ${escHtml(w.dueAt)}` : ''}</div>`;
  }).join('') || '<span class="muted">暂无工单</span>';
  const inspections = (d.inspections || []).map((x) => {
    const label = x.result === 'pass' ? '通过' : x.result === 'rectification' ? '限期整改' : '发现问题';
    const cls = x.result === 'pass' ? 'green' : x.result === 'rectification' ? 'danger' : 'orange';
    return `<div class="muted" style="margin:4px 0"><span class="tag ${cls}">${label}</span> ${escHtml(x.summary)} <span style="font-size:11px">${escHtml(String(x.createdAt || '').slice(0, 10))} · ${escHtml(x.createdBy || '')}</span></div>`;
  }).join('') || '<span class="muted">暂无巡店记录</span>';
  document.getElementById('mdTitle').textContent = m.name || '商家详情';
  document.getElementById('mdBody').innerHTML =
    row('商家 ID', escHtml(m.id)) +
    row('登录账号', escHtml(m.username || m.name) + (m.mustChangePassword ? ' <span class="tag orange">初始密码</span>' : '')) +
    row('联系人', escHtml(m.contact || '-')) +
    row('类目 / 区域', `${escHtml(m.category || '-')} / ${escHtml(m.region || '未分区')}`) +
    row('运营分组', `<span class="tag ${groupCls}">${groupTxt}</span>`) +
    row('标签', (m.tags || []).length ? m.tags.map((t) => `<span class="tag">${escHtml(t)}</span>`).join(' ') : '-') +
    row('运营负责人', m.ownerName ? escHtml(m.ownerName) : '<span class="warn">未分配</span>') +
    row('风险等级', `<span class="tag ${riskCls}">${riskTxt}</span>`) +
    row('健康度', `<span class="tag ${healthCls}">${healthTxt} ${m.healthScore}</span>` +
      `<div style="margin-top:4px">${factors}</div>`) +
    row('资质到期日', escHtml(m.licenseExpireAt || '未登记')) +
    row('状态', `<span class="tag ${m.status === 'active' ? 'green' : 'danger'}">${m.status === 'active' ? '正常' : '已停用'}</span>`) +
    (m.statusReason ? row('停用原因', escHtml(m.statusReason)) : '') +
    row('余额', `<b class="money">${yuan(m.balanceFen)}</b>`) +
    row('冻结中（提现）', yuan(m.withdrawFrozenFen)) +
    row('挂账（欠款）', m.debtFen ? `<span class="warn">${yuan(m.debtFen)}</span>` : '-') +
    row('收款微信', m.receiverBound ? `<span class="tag green">已绑定</span> ${escHtml(m.receiverName || '')}` : '<span class="tag danger">未绑定</span>') +
    row('券数 / 广告投放', `${m.couponCount == null ? '-' : m.couponCount} / ${m.adBookings == null ? '-' : m.adBookings}`) +
    row('门店档案', store
      ? `${escHtml(store.name)}<div class="muted">${escHtml(store.id)} · ${store.status === 'active' ? '营业中' : '已停用'}${d.stores.length > 1 ? ` · 共 ${d.stores.length} 店` : ' · 默认一店'}</div>`
      : '<span class="warn">未建档</span>') +
    row('门店坐标', Number.isFinite(lat) && Number.isFinite(lng)
      ? `<span class="tag green">已选点</span> ${lat.toFixed(4)},${lng.toFixed(4)}`
      : '<span class="tag orange">未选点（不进附近）</span>') +
    row('最近登录', escHtml(m.lastLoginAt || '-')) +
    `<div class="drawer-acts">
      <button class="sm" data-act="editMerchantProfile" data-id="${escHtml(m.id)}">编辑运营档案</button>
      <button class="sm ghost" data-act="toggleMerchant" data-id="${escHtml(m.id)}" data-p1="${escHtml(m.status)}">${m.status === 'active' ? '停用商家' : '启用商家'}</button>
      <button class="sm ghost" data-act="resetPassword" data-id="${escHtml(m.id)}">重置密码</button>
      <button class="sm plain" data-act="resetToken" data-id="${escHtml(m.id)}">重置 token</button>
    </div>
    <h4 style="margin:16px 0 6px">异常工单</h4>${workOrders}
    <h4 style="margin:16px 0 6px">巡店 / 整改记录</h4>${inspections}
    <div class="frow" style="margin-top:8px;padding-top:10px;border-top:1px dashed var(--line)">
      <div class="field"><div class="f-label">巡店结果</div><select id="insResult"><option value="pass">通过</option><option value="issue">发现问题</option><option value="rectification">限期整改</option></select></div>
      <div class="field" style="flex:1;min-width:180px"><div class="f-label">摘要</div><input id="insSummary" placeholder="如：证照已更新 / 后厨需整改" style="width:100%"></div>
      <div class="field"><div class="f-label">下次巡店</div><input id="insNext" type="date"></div>
      <div class="field"><div class="f-label">整改截止</div><input id="insDue" type="date"></div>
      <button class="sm" data-act="createInspection" data-id="${escHtml(m.id)}">记录巡店</button>
    </div>`;
}

function editMerchantProfile(id) {
  const m = (MD_DETAIL && MD_DETAIL.merchant && String(MD_DETAIL.merchant.id) === String(id))
    ? MD_DETAIL.merchant
    : MERCHANT_CACHE.find((x) => String(x.id) === String(id));
  if (!m) return toast('商家信息已过期，请重新打开详情', 'err');
  MD_CURRENT_ID = String(id);
  document.getElementById('mdTitle').textContent = '编辑运营档案 · ' + m.name;
  document.getElementById('mdBody').innerHTML = `<div class="frow">
    <div class="field"><div class="f-label">联系人 / 电话</div><input id="mdContact" value="${escHtml(m.contact || '')}" style="width:180px"></div>
    <div class="field"><div class="f-label">类目</div><input id="mdCategory" value="${escHtml(m.category || '')}" style="width:130px"></div>
    <div class="field"><div class="f-label">区域</div><input id="mdRegion" value="${escHtml(m.region || '')}" placeholder="如 Kent" style="width:130px"></div>
    <div class="field"><div class="f-label">标签（逗号分隔）</div><input id="mdTags" value="${escHtml((m.tags || []).join(','))}" style="width:180px"></div>
    <div class="field"><div class="f-label">风险等级</div><select id="mdRisk"><option value="normal">正常</option><option value="watch">关注</option><option value="rectification">限期整改</option></select></div>
    <div class="field"><div class="f-label">资质到期日</div><input id="mdLicense" type="date" value="${escHtml(m.licenseExpireAt || '')}"></div>
    <div class="field" style="flex:1;min-width:240px"><div class="f-label">门店地址</div><input id="mdAddress" value="${escHtml(m.address || '')}" style="width:100%"></div>
    <div class="field"><div class="f-label">纬度</div><input id="mdLat" value="${m.lat == null ? '' : escHtml(m.lat)}" style="width:110px"></div>
    <div class="field"><div class="f-label">经度</div><input id="mdLng" value="${m.lng == null ? '' : escHtml(m.lng)}" style="width:110px"></div>
    </div>
    <p class="muted">名称、登录账号、余额、收款账户和 token 不在此修改；资金一律走原业务链路。</p>
    <div class="drawer-acts"><button class="sm" data-act="saveMerchantProfile" data-id="${escHtml(m.id)}">保存</button>
    <button class="sm plain" data-act="showMerchant" data-id="${escHtml(m.id)}">取消</button></div>`;
  document.getElementById('mdRisk').value = m.riskLevel || 'normal';
  document.getElementById('merchantDrawer').classList.add('on');
}

async function saveMerchantProfile(id) {
  const val = (x) => (document.getElementById(x) || {}).value || '';
  const patch = {
    contact: val('mdContact').trim(), category: val('mdCategory').trim(),
    region: val('mdRegion').trim(), tags: val('mdTags'),
    riskLevel: val('mdRisk'), licenseExpireAt: val('mdLicense'),
    address: val('mdAddress').trim(), lat: val('mdLat').trim(), lng: val('mdLng').trim(),
  };
  const r = await post('/api/admin/merchants/update', { merchantId: id, patch });
  if (r.error) return toast('保存失败：' + r.error, 'err');
  toast('运营档案已保存');
  await loadMerchants();
  await showMerchant(id);
}

function closeMerchantDrawer() { closeDrawer('merchantDrawer'); MD_CURRENT_ID = ''; }

async function createMerchant() {
  const val = (id) => (document.getElementById(id) || {}).value || '';
  const body = {
    name: val('mchName').trim(), contact: val('mchContact').trim(),
    username: val('mchUsername').trim(), password: val('mchPassword'),
    category: val('mchCategory').trim(), region: val('mchRegion').trim(),
    tags: val('mchTags'), licenseExpireAt: val('mchLicense'),
    address: val('mchAddress').trim(), ownerAdminId: val('mchOwner'),
  };
  const r = await post('/api/admin/merchants/create', body);
  if (r.error) { document.getElementById('mchCreateResult').textContent = '失败：' + r.error; return; }
  document.getElementById('mchCreateResult').textContent = '创建成功，凭据见弹窗。';
  showSecret('商家账号创建成功', [
    { label: '商家 ID', value: r.merchant.id },
    { label: '登录账号', value: r.merchant.username },
    { label: '初始密码', value: r.initialPassword },
  ], '请把「登录账号 + 初始密码」通过安全渠道转交商家，并提醒首次登录后立即改密。\n商家登录入口：微信打开「八方聚」小程序 → 底部「我的」→「商家服务」→「商家登录」；电脑端也可用浏览器打开 /merchant.html 登录。');
  ['mchName', 'mchContact', 'mchUsername', 'mchPassword', 'mchTags', 'mchAddress'].forEach((id) => { const el = document.getElementById(id); if (el) el.value = ''; });
  loadMerchants(); loadMerchantMeta();
}

async function resetPassword(id) {
  const pwd = prompt('设置新密码（留空自动生成；生产环境需大于 10 位且含字母与数字）：', '');
  if (pwd === null) return;
  const r = await post('/api/admin/merchants/reset-password', { merchantId: String(id), password: pwd.trim() });
  if (r.error) { toast('失败：' + r.error, 'err'); return; }
  showSecret('商家密码已重置', [
    { label: '账号', value: r.username },
    { label: '新密码', value: r.initialPassword },
  ], '原登录已失效。新密码仅本次展示，请复制后通过安全渠道转交商家。');
  loadMerchants();
}

async function toggleMerchant(id, status) {
  const to = status === 'active' ? 'disabled' : 'active';
  let reason = '';
  if (to === 'disabled') {
    reason = prompt('请输入停用原因（必填，商家停用后登录与接口访问立即失效）：', '');
    if (reason === null) return;
    reason = reason.trim();
    if (!reason) return toast('停用必须填写原因', 'err');
  } else if (!confirm(`确认启用商家 ${id}？`)) return;
  const r = await post('/api/admin/merchants/status', { merchantId: id, status: to, reason });
  r.error ? toast('失败：' + r.error, 'err') : toast(`已${to === 'active' ? '启用' : '停用'}`);
  loadMerchants();
}

async function resetToken(id) {
  if (!confirm(`确认为商家 ${id} 重置登录 token？该商家的现有会话（小程序端/H5端）将全部失效，需重新登录。`)) return;
  const r = await post('/api/admin/merchants/reset-token', { merchantId: id });
  if (r.error) { toast('失败：' + r.error, 'err'); }
  else showSecret('商家 token 已重置', [{ label: '新 token', value: r.token }], '该商家其他设备已全部下线，重新登录即可（小程序「我的」→ 商家服务，或浏览器 /merchant.html）。新 token 仅本次展示；仅 API 对接方需要，商家日常用账号密码登录。');
  loadMerchants();
}

async function batchAssignMerchants() {
  const merchantIds = selectedMerchantIds();
  if (!merchantIds.length) return toast('请先勾选商家', 'err');
  const ownerAdminId = (document.getElementById('batchOwner') || {}).value || '';
  const region = (document.getElementById('batchRegion') || {}).value || '';
  const tags = (document.getElementById('batchTags') || {}).value || '';
  const tagMode = (document.getElementById('batchTagMode') || {}).value || 'add';
  if (!ownerAdminId && !region && !tags) return toast('请至少填写一项要调整的内容', 'err');
  if (!confirm(`确认批量更新 ${merchantIds.length} 家商家？操作会写入审计日志。`)) return;
  const r = await post('/api/admin/merchants/assign', { merchantIds, ownerAdminId: ownerAdminId || undefined, region: region || undefined, tags, tagMode });
  if (r.error) return toast('批量更新失败：' + r.error, 'err');
  toast(`已更新 ${r.updated || 0} 家商家`);
  loadMerchants(); loadMerchantMeta();
}

async function exportMerchants() {
  try {
    const r = await authed('/api/admin/merchants/export?' + merchantQueryParams(false).toString());
    if (!r.ok) return toast('导出失败', 'err');
    const blob = await r.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'merchants.csv'; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  } catch (e) { toast('导出失败：' + e.message, 'err'); }
}

function toggleMerchantImport() {
  const el = document.getElementById('merchantImportCard');
  if (!el) return;
  el.style.display = el.style.display === 'none' ? '' : 'none';
  if (el.style.display !== 'none') el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/** 读取本地 CSV 到导入框；实际上传仍走逐行校验，不在浏览器里直接写库 */
function readMerchantImportFile(input) {
  const file = input && input.files && input.files[0];
  if (!file) return;
  if (file.size > 1024 * 1024) return toast('CSV 文件不能超过 1MB', 'err');
  const reader = new FileReader();
  reader.onload = () => {
    const box = document.getElementById('merchantImportText');
    if (box) box.value = String(reader.result || '');
    toast('CSV 已读取，请核对表头后开始导入');
  };
  reader.onerror = () => toast('读取文件失败', 'err');
  reader.readAsText(file, 'utf-8');
}

/** 轻量 CSV 解析：支持引号、逗号、CRLF；首行为表头 */
function parseMerchantCsv(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  const s = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { cell += '"'; i += 1; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  if (rows.length < 2) return [];
  const aliases = {
    名称: 'name', 商家名称: 'name', name: 'name',
    联系人: 'contact', 联系电话: 'contact', contact: 'contact',
    登录账号: 'username', 账号: 'username', username: 'username',
    类目: 'category', category: 'category', 区域: 'region', region: 'region',
    标签: 'tags', tags: 'tags', 地址: 'address', address: 'address',
    资质到期日: 'licenseExpireAt', licenseExpireAt: 'licenseExpireAt',
    纬度: 'lat', lat: 'lat', 经度: 'lng', lng: 'lng',
    负责人ID: 'ownerAdminId', ownerAdminId: 'ownerAdminId',
  };
  const headers = rows[0].map((h) => aliases[String(h).trim()] || String(h).trim());
  return rows.slice(1).filter((r) => r.some((c) => String(c).trim())).map((r) => {
    const obj = {};
    headers.forEach((h, i) => { if (h) obj[h] = r[i] == null ? '' : String(r[i]).trim(); });
    return obj;
  });
}

async function submitMerchantImport() {
  const text = (document.getElementById('merchantImportText') || {}).value || '';
  const rows = parseMerchantCsv(text);
  if (!rows.length) return toast('未解析到数据，请确认首行为表头且至少有一行商家', 'err');
  if (rows.length > 200) return toast('单次最多导入 200 家', 'err');
  if (!confirm(`确认导入 ${rows.length} 行？成功行将生成独立随机初始密码，失败行会逐条列出。`)) return;
  const r = await post('/api/admin/merchants/import', { rows });
  if (r.error) return toast('导入失败：' + r.error, 'err');
  MERCHANT_IMPORT_CREDENTIALS = r.results || [];
  const ok = MERCHANT_IMPORT_CREDENTIALS.filter((x) => x.ok);
  const bad = MERCHANT_IMPORT_CREDENTIALS.filter((x) => !x.ok);
  document.getElementById('merchantImportResult').innerHTML =
    `<div class="hint-live">成功 ${r.success} 家，失败 ${r.failed} 家。初始密码仅本次展示，请立即下载并安全转交。</div>
     ${ok.length ? '<button class="sm" onclick="downloadImportCredentials()">下载账号与初始密码</button>' : ''}
     ${bad.length ? `<table style="margin-top:10px"><thead><tr><th>行</th><th>名称</th><th>失败原因</th></tr></thead><tbody>${bad.map((x) => `<tr><td>${x.row}</td><td>${escHtml(x.name || '')}</td><td>${escHtml(x.error)}</td></tr>`).join('')}</tbody></table>` : ''}`;
  loadMerchants(); loadMerchantMeta();
}

function csvSafeCell(v) {
  let s = String(v == null ? '' : v);
  if (/^[=+@]/.test(s) || /^-[^\d\s]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}
function downloadImportCredentials() {
  const lines = [['行号', '商家ID', '名称', '登录账号', '初始密码', '结果/错误'].map(csvSafeCell).join(',')];
  for (const x of MERCHANT_IMPORT_CREDENTIALS) {
    lines.push([x.row, x.merchantId || '', x.name || '', x.username || '', x.initialPassword || '', x.ok ? '成功' : x.error].map(csvSafeCell).join(','));
  }
  const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = 'merchant-credentials.csv'; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function loadSettlement() {
  const id = document.getElementById('settleMerchantId').value.trim();
  const el = document.getElementById('settleResult');
  if (!id) { el.textContent = '请输入商家 ID'; return; }
  try {
    const d = await authed('/api/admin/merchants/settlement?merchantId=' + encodeURIComponent(id)).then((r) => r.json());
    if (d.error) { el.textContent = '查询失败：' + d.error; return; }
    // 后端 /api/admin/merchants/settlement 返回的是「元」字段（earnedBalanceYuan / earnedFrozenYuan /
    // adSpendYuan / withdrawAppliedYuan / ...ServiceFeeYuan），只有 withdrawDoneFen 是分；
    // 此前前端按 xxxFen 读取不存在的字段，冻结/广告/提现金额恒显示 ¥0.00。
    const toFen = (y) => Math.round(Number(y || 0) * 100);
    el.innerHTML = `<b>${escHtml(d.merchantId)}</b> ｜ ${escHtml(d.month || '')} 结算口径<br>
      已赚余额：<b class="money">${yuan(toFen(d.earnedBalanceYuan))}</b> ｜ 冻结中：${yuan(toFen(d.earnedFrozenYuan))} ｜ 广告花费：${yuan(toFen(d.adSpendYuan))}<br>
      提现申请：${yuan(toFen(d.withdrawAppliedYuan))} ｜ 提现已发放：${yuan(d.withdrawDoneFen || 0)} ｜ 订单流水：${d.orderFlowCount || 0} 笔<br>
      联盟核销：${d.allianceCount || 0} 单 · 核销金额 ${yuan(toFen(d.allianceAmountYuan))} · 券服务费 ${yuan(toFen(d.couponServiceFeeYuan))} · 核销服务费 ${yuan(toFen(d.verifyServiceFeeYuan))} · 服务费合计 <b class="money">${yuan(toFen(d.serviceFeeTotalYuan))}</b><br>
      <span class="muted">${escHtml(d.notice || '')}</span>`;
  } catch (e) { el.textContent = '查询失败：' + e.message; }
}
// ---------- 联盟服务单（V3.6） ----------
async function loadAlliance() {
  const d = await authed('/api/admin/alliance-orders').then((r) => r.json());
  const s = d.summary || {};
  document.getElementById('allianceSummary').innerHTML =
    ` 核销 ${s.count || 0} 单 · 消费额 <b class="money">${yuan(s.amountFen)}</b> · 服务费 ${yuan((s.couponServiceFeeFen || 0) + (s.verifyServiceFeeFen || 0))} · 佣金基数 ${yuan(s.baseFen)}`;
  document.querySelector('#alliance tbody').innerHTML = (d.list || []).map((a) =>
    `<tr><td class="muted">${escHtml(String(a.createdAt || '').slice(0, 16).replace('T', ' '))}</td><td>${escHtml(a.merchantName || a.merchantId)}</td><td>${escHtml(a.couponTitle || a.couponId)}</td>
      <td>${yuan(a.amountFen)}</td><td>${yuan(a.couponServiceFeeFen)}</td><td>${yuan(a.verifyServiceFeeFen)}</td><td>${yuan(a.baseFen)}</td></tr>`).join('')
    || '<tr><td colspan="7"><div class="empty"><div class="e-icon">🤝</div>暂无核销记录</div></td></tr>';
}
// ---------- 联盟服务费应收台账（V4.4：核销挂账 → 确认收款 → 才入账） ----------
async function loadFeeBills() {
  const merchantId = (document.getElementById('feeMerchantId').value || '').trim();
  const month = (document.getElementById('feeMonth').value || '').trim();
  const q = [];
  if (merchantId) q.push('merchantId=' + encodeURIComponent(merchantId));
  if (month) q.push('month=' + encodeURIComponent(month));
  const d = await authed('/api/admin/merchant-fee-bills' + (q.length ? '?' + q.join('&') : '')).then((r) => r.json());
  const s = d.summary || {};
  document.getElementById('feeSummary').innerHTML =
    ` 应缴 ${s.dueCount || 0} 笔 / <b class="money">${yuan(s.dueFen || 0)}</b> ｜ 已收 ${s.paidCount || 0} 笔 / <b class="money">${yuan(s.paidFen || 0)}</b> ｜ 累计服务费 ${yuan(s.grossFen || 0)}`;
  document.querySelector('#feeBills tbody').innerHTML = (d.list || []).map((b) => {
    const paid = b.status === 'paid';
    const diff = b.shortageFen > 0 ? `<span class="muted">（欠 ${yuan(b.shortageFen)}）</span>` : '';
    return `<tr>
      <td class="muted">${escHtml(String(b.createdAt || '').slice(0, 16).replace('T', ' '))}</td>
      <td>${escHtml(b.merchantName || b.merchantId)}</td>
      <td>${escHtml(b.couponTitle || '')}</td>
      <td>${yuan(b.amountFen || 0)}</td>
      <td><b class="money">${yuan(b.grossFeeFen || 0)}</b>${diff}</td>
      <td>${paid ? '<span class="tag green">已收</span>' : '<span class="tag orange">待收</span>'}</td>
      <td>${paid
        ? `<span class="muted">${escHtml(String(b.paidAt || '').slice(0, 10))}</span>`
        : `<button class="sm" onclick="payFeeBill('${escHtml(String(b.id))}')">标记已收</button>`}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="7"><div class="empty"><div class="e-icon">🧾</div>暂无应收账单（平台默认不向商家收取服务费，如需计费请在「参数设置」调整联盟费率）</div></td></tr>';
}

async function payFeeBill(id) {
  if (!confirm('确认已实际收到该笔服务费？确认后将计入平台收入并划入储备专户，同时解冻对应联盟分佣。')) return;
  const r = await post('/api/admin/merchant-fee-bills/pay', { billId: id });
  if (r.error) { alert('操作失败：' + r.error); return; }
  loadFeeBills();
  loadAlliance();
}

async function payFeeMonth() {
  const merchantId = (document.getElementById('feeMerchantId').value || '').trim();
  const month = (document.getElementById('feeMonth').value || '').trim();
  if (!merchantId) { alert('请先填写商家 ID（按月收款必须指定商家）'); return; }
  if (!confirm(`确认已收到该商家 ${month || '当月'} 的全部待收服务费？`)) return;
  const r = await post('/api/admin/merchant-fee-bills/pay-month', { merchantId, month });
  if (r.error) { alert('操作失败：' + r.error); return; }
  alert(`已确认 ${r.paidCount || 0} 笔，合计 ${yuan(r.receivedFen || 0)}`);
  loadFeeBills();
  loadAlliance();
}

