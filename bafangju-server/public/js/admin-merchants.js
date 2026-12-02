// admin-merchants.js —— 商家管理（入驻审核 / 建档 / 结算 / 联盟服务单）
// ==================== 商家管理 ====================
async function loadEntryApps() {
  // authed() 返回 fetch 的 Response，必须先解析 JSON（此前直接 list.map 会抛 TypeError，
  // 导致「商家管理 → 入驻申请」表格永远空白，审核人员看不到证照与通过/驳回按钮）
  const list = await authed('/api/admin/merchant-applications').then((r) => r.json());
  const ST = { pending_review: ['待审核', 'blue'], approved: ['已通过', 'green'], rejected: ['已驳回', 'danger'] };
  document.querySelector('#entryApps tbody').innerHTML = list.map((a) => {
    const [txt, cls] = ST[a.status] || [a.status, ''];
    // 证照：两个按钮（照 / 头），统一调用带鉴权的私有文件查看
    const license = a.licenseImgUrl ? `<button class="sm" data-act="viewUpload" data-id="${escHtml(a.licenseImgUrl)}" title="营业执照">照</button>` : '<span class="muted">—</span>';
    const shop = a.shopImgUrl ? `<button class="sm ghost" data-act="viewUpload" data-id="${escHtml(a.shopImgUrl)}" title="门头照">头</button>` : '<span class="muted">—</span>';
    // 地址超长截断 + hover 提示；去掉经纬度（抽屉或详情里看），只保留选点状态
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
// 入驻证照查看（P0-3）：证照存私有目录、不经静态路由公开，必须带管理后台会话拉取，
// 因此不能用 <a href> 直连（无 Authorization 头会被 401）。
async function viewUpload(url) {
  const u = String(url || '');
  if (!u) return toast('文件地址无效', 'err');
  if (u.startsWith('/uploads/')) { window.open(u, '_blank'); return; } // 历史遗留公开路径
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
  loadEntryApps(); loadMerchants(); loadOverview();
}
// 列表瘦身（14 列 → 7 列）：完整资料进右侧详情抽屉，避免横向滚动看不到操作
let MERCHANT_CACHE = [];
let MD_CURRENT_ID = '';
async function loadMerchants() {
  const list = await authed('/api/admin/merchants').then((r) => r.json());
  MERCHANT_CACHE = Array.isArray(list) ? list : [];
  document.querySelector('#merchants tbody').innerHTML = MERCHANT_CACHE.map((m) =>
    `<tr><td>${escHtml(m.name)}<div class="muted">${escHtml(m.id)}</div></td>
      <td>${escHtml(m.username || m.name)}${m.mustChangePassword ? ' <span class="tag orange">初始密码</span>' : ''}</td>
      <td>${escHtml(m.contact || '-')}</td>
      <td><span class="tag ${m.status === 'active' ? 'green' : 'danger'}">${m.status === 'active' ? '正常' : '已停用'}</span>
          ${m.category ? `<span class="tag blue">${escHtml(m.category)}</span>` : '<span class="tag orange">未分类</span>'}
          ${m.lat == null || m.lng == null ? '<span class="tag orange">未选点</span>' : ''}</td>
      <td class="money">${yuan(m.balanceFen)}</td>
      <td>${m.debtFen ? `<span class="warn">${yuan(m.debtFen)}</span>` : '-'}</td>
      <td><button class="sm plain" data-act="showMerchant" data-id="${escHtml(m.id)}">详情</button>
          <button class="sm ghost" data-act="toggleMerchant" data-id="${escHtml(m.id)}" data-p1="${escHtml(m.status)}">${m.status === 'active' ? '停用' : '启用'}</button>
          <button class="sm ghost" data-act="resetPassword" data-id="${escHtml(m.id)}">重置密码</button></td></tr>`).join('')
    || '<tr><td colspan="7"><div class="empty"><div class="e-icon">🏪</div>暂无商家</div></td></tr>';
  // 抽屉开着时同步刷新（停用 / 重置密码后状态要立刻反映）
  if (MD_CURRENT_ID && document.getElementById('merchantDrawer').classList.contains('on')) showMerchant(MD_CURRENT_ID);
}
/** 商家详情抽屉：承接从列表里移出的收款微信 / 券数 / 广告投放 / 坐标 / 最近登录 + 门店主页只读 + 资料编辑 */
function showMerchant(id) {
  const m = MERCHANT_CACHE.find((x) => String(x.id) === String(id));
  if (!m) return toast('商家信息已过期，请刷新列表', 'err');
  MD_CURRENT_ID = String(id);
  const row = (k, v) => `<div class="kv"><div class="k">${k}</div><div class="v">${v}</div></div>`;
  const lat = Number(m.lat); const lng = Number(m.lng);
  const hasCoord = m.lat != null && m.lng != null && Number.isFinite(lat) && Number.isFinite(lng);
  const cover = m.coverUrl
    ? `<a href="${escHtml(m.coverUrl)}" target="_blank" rel="noopener">查看大图</a><img src="${escHtml(m.coverUrl)}" alt="门头照" style="display:block;max-width:100%;margin-top:6px;border-radius:8px">`
    : '<span class="muted">未上传</span>';
  document.getElementById('mdTitle').textContent = m.name || '商家详情';
  document.getElementById('mdBody').innerHTML =
    row('商家 ID', escHtml(m.id)) +
    row('登录账号', escHtml(m.username || m.name) + (m.mustChangePassword ? ' <span class="tag orange">初始密码</span>' : '')) +
    row('联系人', escHtml(m.contact || '-')) +
    row('经营类目', escHtml(m.category || '-')) +
    row('门店地址', escHtml(m.address || '-')) +
    row('状态', `<span class="tag ${m.status === 'active' ? 'green' : 'danger'}">${m.status === 'active' ? '正常' : '已停用'}</span>`) +
    row('余额', `<b class="money">${yuan(m.balanceFen)}</b>`) +
    row('冻结中（提现）', yuan(m.withdrawFrozenFen)) +
    row('挂账（欠款）', m.debtFen ? `<span class="warn">${yuan(m.debtFen)}</span>` : '-') +
    row('收款微信', m.receiverBound ? `<span class="tag green">已绑定</span> ${escHtml(m.receiverName || '')}` : '<span class="tag danger">未绑定</span>') +
    row('券数', m.couponCount == null ? '-' : String(m.couponCount)) +
    row('广告投放', m.adBookings == null ? '-' : String(m.adBookings)) +
    row('门店坐标', hasCoord
      ? `<span class="tag green">已选点</span> ${lat.toFixed(4)},${lng.toFixed(4)}`
      : '<span class="tag orange">未选点（不进附近）</span>') +
    row('门头照', cover) +
    row('门店简介', escHtml(m.intro || '-')) +
    row('营业时间', escHtml(m.businessHours || '-')) +
    row('联系电话', escHtml(m.phone || '-')) +
    row('门店主页更新', escHtml(m.profileUpdatedAt || '-')) +
    row('最近登录', escHtml(m.lastLoginAt || '-')) +
    // 资料编辑：名称 / 联系人 / 类目 / 地址 / 坐标（此前后台无任何修改入口，改名换类目只能停用重建）
    `<div class="frow" style="margin-top:14px">
      <div class="field"><div class="f-label">商家名称</div><input id="mdName" value="${escHtml(m.name || '')}" style="width:180px"></div>
      <div class="field"><div class="f-label">联系人 / 电话</div><input id="mdContact" value="${escHtml(m.contact || '')}" style="width:150px"></div>
    </div>
    <div class="frow" style="margin-top:8px">
      <div class="field"><div class="f-label">经营类目</div><select id="mdCategory" style="width:130px"></select></div>
      <div class="field"><div class="f-label">门店地址</div><input id="mdAddress" value="${escHtml(m.address || '')}" style="width:220px"></div>
    </div>
    <div class="frow" style="margin-top:8px">
      <div class="field"><div class="f-label">纬度</div><input id="mdLat" value="${hasCoord ? escHtml(String(m.lat)) : ''}" placeholder="如 23.1291" style="width:110px"></div>
      <div class="field"><div class="f-label">经度</div><input id="mdLng" value="${hasCoord ? escHtml(String(m.lng)) : ''}" placeholder="如 113.3644" style="width:110px"></div>
      <button class="sm" data-act="saveMerchant" data-id="${escHtml(m.id)}">保存资料</button>
    </div>
    <div class="muted" style="margin-top:6px">坐标留空保存 = 清除选点（该商家将不再出现在附近商家）；改名后「按名称登录」失效，登录账号不变。</div>
    <div class="drawer-acts">
      <button class="sm ghost" data-act="toggleMerchant" data-id="${escHtml(m.id)}" data-p1="${escHtml(m.status)}">${m.status === 'active' ? '停用商家' : '启用商家'}</button>
      <button class="sm ghost" data-act="resetPassword" data-id="${escHtml(m.id)}">重置密码</button>
      <button class="sm plain" data-act="resetToken" data-id="${escHtml(m.id)}">重置 token</button>
    </div>`;
  // 类目下拉：平台词表 + 历史类目（不在词表内的旧值单独补一项，避免保存时被悄悄清空）
  const sel = document.getElementById('mdCategory');
  const current = m.category || '';
  let opts = '<option value="">（未分类）</option>'
    + MERCHANT_CATEGORIES.map((n) => `<option value="${escHtml(n)}">${escHtml(n)}</option>`).join('');
  if (current && !MERCHANT_CATEGORIES.includes(current)) {
    opts += `<option value="${escHtml(current)}">${escHtml(current)}（历史类目）</option>`;
  }
  sel.innerHTML = opts;
  sel.value = current;
  document.getElementById('merchantDrawer').classList.add('on');
}
/** 保存商家资料（名称 / 联系人 / 类目 / 地址 / 坐标）；成功后刷新列表与抽屉 */
async function saveMerchant(id) {
  const coord = readCoordInputs('mdLat', 'mdLng');
  if (coord === false) return toast('经纬度须同时填写且在合法范围内', 'err');
  const r = await post('/api/admin/merchants/update', {
    merchantId: String(id),
    name: document.getElementById('mdName').value.trim(),
    contact: document.getElementById('mdContact').value.trim(),
    category: document.getElementById('mdCategory').value,
    address: document.getElementById('mdAddress').value.trim(),
    lat: coord.lat, lng: coord.lng,
  });
  if (r.error) return toast('保存失败：' + r.error, 'err');
  toast('商家资料已保存');
  loadMerchants();
}
function closeMerchantDrawer() { closeDrawer('merchantDrawer'); MD_CURRENT_ID = ''; }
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

// ---------- 经营类目词表（与商品类目同源，建档 / 编辑共用） ----------
let MERCHANT_CATEGORIES = [];
async function loadMerchantCategories() {
  try {
    // 公开只读接口：与小程序入驻表单同一份词表，避免后台建档与用户端图标对不上
    const r = await fetch('/api/merchant-categories').then((x) => x.json());
    const list = ((r && r.categories) || []).map((c) => c && c.name).filter(Boolean);
    if (!list.length) return;
    MERCHANT_CATEGORIES = list;
    const opts = '<option value="">（未分类）</option>' + list.map((n) => `<option value="${escHtml(n)}">${escHtml(n)}</option>`).join('');
    ['mchCategory', 'mdCategory'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = opts;
    });
  } catch (e) { /* 词表拉取失败不阻塞建档：类目可留空，后续再编辑 */ }
}
/** 读表单里的经纬度：要么都填且合法，要么都留空（返回 null）；不合法返回 false */
function readCoordInputs(latId, lngId) {
  const latRaw = document.getElementById(latId).value.trim();
  const lngRaw = document.getElementById(lngId).value.trim();
  if (latRaw === '' && lngRaw === '') return { lat: null, lng: null };
  if (latRaw === '' || lngRaw === '') return false;
  const lat = Number(latRaw);
  const lng = Number(lngRaw);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) return false;
  if (!Number.isFinite(lng) || lng < -180 || lng > 180) return false;
  return { lat, lng };
}
async function createMerchant() {
  const name = document.getElementById('mchName').value.trim();
  const contact = document.getElementById('mchContact').value.trim();
  const username = document.getElementById('mchUsername').value.trim();
  const password = document.getElementById('mchPassword').value;
  const category = document.getElementById('mchCategory').value;
  const address = document.getElementById('mchAddress').value.trim();
  const coord = readCoordInputs('mchLat', 'mchLng');
  const resultEl = document.getElementById('mchCreateResult');
  if (coord === false) { resultEl.textContent = '失败：经纬度须同时填写且在合法范围内（纬度 -90~90，经度 -180~180）'; return; }
  // 类目 / 地址 / 坐标一并建档：缺了坐标商家不会进「附近商家」，缺了类目用户端图标只能兜底
  const r = await post('/api/admin/merchants/create', {
    name, contact, username, password, category, address, lat: coord.lat, lng: coord.lng,
  });
  if (r.error) { resultEl.textContent = '失败：' + r.error; return; }
  resultEl.textContent = '创建成功，凭据见弹窗。';
  showSecret('商家账号创建成功', [
    { label: '商家 ID', value: r.merchant.id },
    { label: '登录账号', value: r.merchant.username },
    { label: '初始密码', value: r.initialPassword },
  ], '请把「登录账号 + 初始密码」通过安全渠道转交商家，并提醒首次登录后立即改密。\n商家登录入口：微信打开「八方聚」小程序 → 底部「我的」→「商家服务」→「商家登录」；电脑端也可用浏览器打开 /merchant.html 登录。');
  ['mchName', 'mchContact', 'mchUsername', 'mchPassword', 'mchAddress', 'mchLat', 'mchLng'].forEach((id) => { document.getElementById(id).value = ''; });
  document.getElementById('mchCategory').value = '';
  loadMerchants();
}
async function resetPassword(id) {
  const pwd = prompt('设置新密码（留空自动生成，至少 6 位）：', '');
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
  if (to === 'disabled' && !confirm(`确认为停用商家 ${id}？其登录与接口访问将立即失效；用户端不再展示其商品、不可下单，券不可再领（用户已领取的券将无法核销）。`)) return;
  const r = await post('/api/admin/merchants/status', { merchantId: id, status: to });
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


// ==================== 商家券管理（平台侧） ====================
// 背景：后台此前看不到任何商家券（列表只显示「券数」），问题券（违规文案 / 误发大额 / 商家已停用）无法处置。
// 列表口径与商家端一致：券名 + 面额 + 状态 + 已领 / 已核销；平台可代商家停发或恢复。
// 状态取值与券域一致：valid（可领取）/ paused（已停发）；券本身没有 expired 状态（过期由 validUntil 判定）。
let MERCHANT_COUPON_CACHE = [];
const CP_STATUS = { valid: ['可领取', 'green'], paused: ['已停发', 'orange'] };
const CP_TYPE = { cash: '代金', discount: '折扣', times: '次卡' };
const cpYuan = (fen) => ((Number(fen) || 0) / 100).toFixed(2);
async function loadMerchantCoupons() {
  const list = await authed('/api/admin/coupons?limit=200').then((r) => r.json());
  MERCHANT_COUPON_CACHE = Array.isArray(list) ? list : [];
  document.querySelector('#merchantCoupons tbody').innerHTML = MERCHANT_COUPON_CACHE.map((c) => {
    const [txt, cls] = CP_STATUS[c.status] || [c.status, ''];
    const face = c.type === 'discount' ? `${(Number(c.discountRate) * 10).toFixed(1)} 折`
      : c.type === 'times' ? (Number(c.totalTimes) > 1 ? `${escHtml(c.totalTimes)} 次卡/服务` : '次卡/服务（单次）')
        : `${cpYuan(c.amountOffFen)} 元（满 ${cpYuan(c.minSpendFen)}）`;
    // 领取后 N 天内有效，或指定截止日；两者都没有则显示「长期有效」
    const valid = c.validUntil ? `至 ${escHtml(String(c.validUntil).slice(0, 10))}`
      : c.validDays ? `领取后 ${escHtml(c.validDays)} 天内` : '长期有效';
    return `<tr>
      <td><b>${escHtml(c.title)}</b><div class="muted">${escHtml(c.id)}</div></td>
      <td>${escHtml(c.merchantName || '-')}${c.merchantStatus === 'disabled' ? ' <span class="tag danger">已停用</span>' : ''}</td>
      <td>${CP_TYPE[c.type] || escHtml(c.type)} · ${face}</td>
      <td>${escHtml(c.claimed || 0)} / ${escHtml(c.used || 0)}</td>
      <td>${valid}</td>
      <td><span class="tag ${cls}">${txt}</span></td>
      <td>${c.status === 'valid' ? `<button class="sm ghost" data-act="toggleCoupon" data-id="${escHtml(c.id)}" data-p1="paused">停发</button>`
        : c.status === 'paused' ? `<button class="sm" data-act="toggleCoupon" data-id="${escHtml(c.id)}" data-p1="valid">恢复</button>`
          : '<span class="muted">—</span>'}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="7"><div class="empty"><div class="e-icon">🎫</div>暂无商家券</div></td></tr>';
}
/** 平台停发 / 恢复商家券（券归属商家，商家端「我的券」同步生效） */
async function toggleCoupon(id, status) {
  if (status === 'paused' && !confirm('确认停发该券？停发后用户端不再展示、不可领取；已领取的券不受影响。')) return;
  const r = await post('/api/admin/coupons/status', { couponId: String(id), status });
  if (r.error) return toast('操作失败：' + r.error, 'err');
  toast(status === 'paused' ? '已停发' : '已恢复发放');
  loadMerchantCoupons();
}
