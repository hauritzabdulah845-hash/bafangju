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
    const addrFull = escHtml((a.type === 'profile_change' && a.changes && a.changes.address) || a.address || '');
    const addrTag = Number.isFinite(a.lat) && Number.isFinite(a.lng)
      ? '<span class="tag green">已选点</span>' : '<span class="tag orange">未选点</span>';
    const addrCell = `<span title="${addrFull}">${addrFull.length > 26 ? addrFull.slice(0, 26) + '…' : addrFull}</span> ${addrTag}`;
    const isChange = a.type === 'profile_change';
    const CHG = { name: '名称', contact: '联系人', category: '类目', address: '地址', lat: '坐标', lng: '坐标', licenseImgUrl: '营业执照', shopImgUrl: '门店照片' };
    const chgTxt = isChange ? [...new Set(Object.keys(a.changes || {}).map((k) => CHG[k] || k))].join('、') : '';
    const chgDetail = isChange ? Object.entries(a.changes || {})
      .filter(([k]) => !['licenseImgUrl', 'shopImgUrl'].includes(k))
      .map(([k, v]) => `${CHG[k] || k}→${v}`).join('；') : '';
    const personCell = `<b>${escHtml(a.name)}</b>${isChange ? ' <span class="tag orange">资料变更</span>' : ''}<div class="muted" style="font-size:11px">${isChange ? escHtml('变更：' + chgTxt + (chgDetail ? '（' + chgDetail + '）' : '')) : escHtml((a.contact || '-') + ' · ' + (a.phone || '-'))}</div>`;
    return `<tr>
      <td class="muted">${escHtml(a.appliedAt || '')}</td>
      <td>${personCell}</td>
      <td>${escHtml(isChange && a.changes && a.changes.category ? a.changes.category : a.category)}</td>
      <td style="max-width:200px">${addrCell}</td>
      <td>${license} ${shop}</td>
      <td><span class="tag ${cls}">${txt}</span></td>
      <td>${a.status === 'pending_review' ? `<button class="sm" data-act="reviewEntry" data-id="${escHtml(a.id)}" data-p1="true" data-p2="${isChange ? 'change' : ''}">通过</button> <button class="sm ghost" data-act="reviewEntry" data-id="${escHtml(a.id)}" data-p1="false">驳回</button>`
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
async function reviewEntry(id, approved, isChange) {
  let reason = '';
  if (approved) {
    if (!confirm(isChange ? '确认通过资料变更？通过后新资料立即生效。' : '确认通过？通过后自动创建商家账号与初始密码。')) return;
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
  else toast(isChange ? (approved ? '资料变更已通过并生效' : '资料变更已驳回') : '已处理');
  loadEntryApps(); loadMerchants(); loadOverview();
}
// 列表瘦身（14 列 → 8 列）：完整资料进居中宽弹窗编辑（对齐商品管理），不再用右侧抽屉
let MERCHANT_CACHE = [];
let MD_CURRENT_ID = '';
async function loadMerchants() {
  const val = (id) => { const el = document.getElementById(id); return el ? el.value.trim() : ''; };
  const chk = (id) => { const el = document.getElementById(id); return el && el.checked ? '1' : ''; };
  const qs = new URLSearchParams();
  if (val('mchQ')) qs.set('q', val('mchQ'));
  if (val('mchStatus')) qs.set('status', val('mchStatus'));
  if (val('mchCategory')) qs.set('category', val('mchCategory'));
  if (chk('mchUnlocated')) qs.set('unlocated', '1');
  if (chk('mchUnbound')) qs.set('unbound', '1');
  const list = await authed('/api/admin/merchants' + (qs.toString() ? '?' + qs : '')).then((r) => r.json());
  MERCHANT_CACHE = Array.isArray(list) ? list : [];
  const cnt = document.getElementById('mchCount');
  if (cnt) cnt.textContent = `共 ${MERCHANT_CACHE.length} 家`;
  // 类目下拉从当前结果补齐（保留已选值，不覆盖正在筛选的类目）
  const catSel = document.getElementById('mchCategory');
  if (catSel) {
    const cur = catSel.value;
    const cats = [...new Set([...catSel.options].map((o) => o.value).concat(MERCHANT_CACHE.map((m) => m.category || '')))].filter(Boolean);
    catSel.innerHTML = '<option value="">全部类目</option>' + cats.map((c) => `<option value="${escHtml(c)}">${escHtml(c)}</option>`).join('');
    catSel.value = cur;
  }
  document.querySelector('#merchants tbody').innerHTML = MERCHANT_CACHE.map((m) =>
    `<tr><td>${escHtml(m.name)}<div class="muted">${escHtml(m.id)}</div></td>
      <td>${escHtml(m.username || m.name)}${m.mustChangePassword ? ' <span class="tag orange">初始密码</span>' : ''}</td>
      <td>${escHtml(m.contact || '-')}</td>
      <td><span class="tag ${m.status === 'active' ? 'green' : 'danger'}">${m.status === 'active' ? '正常' : '已停用'}</span></td>
      <td class="money">${m.financialReview ? '待核对' : yuan(m.balanceFen)}</td>
      <td>${m.debtFen ? `<span class="warn">${yuan(m.debtFen)}</span>` : '-'}</td>
      <td>${m.boundUserId ? `<span class="tag green">已绑定</span> ${escHtml(m.boundUserName || '')}` : '<span class="tag orange">未绑定</span>'}</td>
      <td><button class="sm plain" data-act="openMerchantModal" data-id="${escHtml(m.id)}">资料/上传</button>
          <button class="sm ghost" data-act="toggleMerchant" data-id="${escHtml(m.id)}" data-p1="${escHtml(m.status)}">${m.status === 'active' ? '停用' : '启用'}</button>
          <button class="sm ghost" data-act="resetPassword" data-id="${escHtml(m.id)}">重置密码</button></td></tr>`).join('')
    || '<tr><td colspan="8"><div class="empty"><div class="e-icon">🏪</div>暂无符合条件的商家</div></td></tr>';
  // 弹窗开着时同步刷新账号区（停用 / 重置密码后状态要立刻反映，不覆盖正在填的表单）
  if (MD_CURRENT_ID && document.getElementById('merchantModal').classList.contains('on')) renderMerchantAccount();
}
// ---------- 商家新增/编辑居中宽弹窗（对齐商品管理 prod-modal，新增与编辑共用一套表单） ----------
const MM_FIELDS = ['mmName', 'mmContact', 'mmCategory', 'mmPhone', 'mmAddress', 'mmLat', 'mmLng',
  'mmBusinessHours', 'mmIntro', 'mmMemberOffer', 'mmCoverUrl', 'mmLicenseUrl', 'mmShopImgUrl'];
let MM_UPLOADING = 0;
function mmVal(id) { return document.getElementById(id).value.trim(); }
function mmSet(id, v) { document.getElementById(id).value = v == null ? '' : String(v); }

/** 打开弹窗：无 id = 新增商家；有 id = 编辑已有商家（完整资料回填） */
function openMerchantModal(id) {
  const m = id ? MERCHANT_CACHE.find((x) => String(x.id) === String(id)) : null;
  if (id && !m) return toast('商家信息已过期，请刷新列表', 'err');
  MD_CURRENT_ID = m ? String(m.id) : '';
  document.getElementById('mmTitle').textContent = m ? `编辑商家 · ${m.name}` : '新增商家';
  document.getElementById('mmSaveBtn').textContent = m ? '保存修改' : '创建商家';
  document.getElementById('mmSaveHint').textContent = '';
  mmSet('mmName', m && m.name); mmSet('mmContact', m && m.contact);
  mmSet('mmCategory', m && m.category); mmSet('mmPhone', m && m.phone);
  mmSet('mmAddress', m && m.address);
  mmSet('mmLat', m && m.lat != null ? m.lat : ''); mmSet('mmLng', m && m.lng != null ? m.lng : '');
  mmSet('mmBusinessHours', m && m.businessHours); mmSet('mmIntro', m && m.intro);
  mmSet('mmMemberOffer', m && m.memberOffer);
  mmSet('mmCoverUrl', m && m.coverUrl); mmSet('mmLicenseUrl', m && m.licenseImgUrl);
  mmSet('mmShopImgUrl', m && m.shopImgUrl);
  mmSet('mmUsername', ''); mmSet('mmPassword', ''); mmSet('mmBoundUserRef', '');
  document.getElementById('mmAccountCreate').style.display = m ? 'none' : '';
  document.getElementById('mmAccountEdit').style.display = m ? '' : 'none';
  const auditEl = document.getElementById('mmAuditList');
  if (auditEl) auditEl.innerHTML = '';
  if (m) renderMerchantAccount();
  syncMerchantThumb();
  renderMerchantPreview();
  document.getElementById('merchantModal').classList.add('on');
}
function closeMerchantModal(e) {
  // 委托模式下 currentTarget 是 document，须与遮罩元素本身比对；点弹窗内部不关闭
  if (e && e.target !== document.getElementById('merchantModal')) return;
  document.getElementById('merchantModal').classList.remove('on');
  MD_CURRENT_ID = '';
}
/** 编辑态账号区：只读信息（余额/收款/券数/坐标/最近登录）+ 专用操作按钮 */
function renderMerchantAccount() {
  const m = MERCHANT_CACHE.find((x) => String(x.id) === MD_CURRENT_ID);
  if (!m) return;
  const row = (k, v) => `<div class="kv"><div class="k">${k}</div><div class="v">${v}</div></div>`;
  const lat = Number(m.lat); const lng = Number(m.lng);
  document.getElementById('mmAccountInfo').innerHTML =
    row('商家 ID', escHtml(m.id)) +
    row('登录账号', escHtml(m.username || m.name) + (m.mustChangePassword ? ' <span class="tag orange">初始密码</span>' : '')) +
    row('状态', `<span class="tag ${m.status === 'active' ? 'green' : 'danger'}">${m.status === 'active' ? '正常' : '已停用'}</span>`) +
    row('余额', `<b class="money">${m.financialReview ? '待核对' : yuan(m.balanceFen)}</b>`) +
    row('冻结中（提现）', m.financialReview ? '待核对' : yuan(m.withdrawFrozenFen)) +
    row('挂账（欠款）', m.debtFen ? `<span class="warn">${yuan(m.debtFen)}</span>` : '-') +
    row('收款微信', m.financialReview ? '待核对' : m.receiverBound ? `<span class="tag green">已绑定</span> ${escHtml(m.receiverName || '')}` : '<span class="tag danger">未绑定</span>') +
    row('绑定用户', m.boundUserId ? `<span class="tag green">已绑定</span> ${escHtml(m.boundUserName || '')}` : '<span class="tag orange">未绑定</span>') +
    row('券数 / 广告投放', `${m.couponCount == null ? '-' : m.couponCount} / ${m.adBookings == null ? '-' : m.adBookings}`) +
    row('门店坐标', Number.isFinite(lat) && Number.isFinite(lng) && m.lat != null
      ? `<span class="tag green">已选点</span> ${lat.toFixed(4)},${lng.toFixed(4)}`
      : '<span class="tag orange">未选点（不进附近）</span>') +
    row('最近登录', escHtml(m.lastLoginAt || '-'));
  document.getElementById('mmAccountActs').innerHTML =
    (m.boundUserId ? '' : `<button class="sm ghost" data-act="bindMerchantUser" data-id="${escHtml(m.id)}">绑定用户账号</button>`) +
    `<button class="sm ghost" data-act="toggleMerchant" data-id="${escHtml(m.id)}" data-p1="${escHtml(m.status)}">${m.status === 'active' ? '停用商家' : '启用商家'}</button>
     <button class="sm ghost" data-act="resetPassword" data-id="${escHtml(m.id)}">重置密码</button>
     <button class="sm plain" data-act="resetToken" data-id="${escHtml(m.id)}">重置 token</button>
     <button class="sm plain" data-act="loadMerchantAudit" data-id="${escHtml(m.id)}">查看审计</button>`;
}
function syncMerchantThumb() {
  const url = mmVal('mmCoverUrl');
  const img = document.getElementById('mmCoverThumb');
  img.style.display = url ? '' : 'none';
  if (url) img.src = url;
  renderMerchantPreview();
}
function pickMerchantFile(id) { document.getElementById(id).click(); }
function viewMerchantImage(inputId) { viewUpload(mmVal(inputId)); }
function clearMerchantImage(inputId, thumbId) {
  mmSet(inputId, '');
  if (thumbId) syncMerchantThumb();
}
function renderMerchantPreview() {
  const el = document.getElementById('mmPreview');
  if (!el) return;
  const cover = mmVal('mmCoverUrl');
  const tags = [mmVal('mmCategory'), mmVal('mmBusinessHours') && `营业 ${mmVal('mmBusinessHours')}`]
    .filter(Boolean).map((t) => `<span class="phone-tag">${escHtml(t)}</span>`).join('');
  el.innerHTML =
    (cover ? `<img class="phone-hero" src="${escHtml(cover)}" alt="">` : '<div class="phone-hero-empty">暂无门头照</div>') +
    `<div class="phone-card"><div class="phone-name">${escHtml(mmVal('mmName') || '商家名称')}</div>` +
    (tags ? `<div class="phone-tags">${tags}</div>` : '') +
    (mmVal('mmMemberOffer') ? `<div class="phone-desc" style="margin-top:8px;color:#8F1F26">会员优惠：${escHtml(mmVal('mmMemberOffer'))}</div>` : '') +
    (mmVal('mmIntro') ? `<div class="phone-desc" style="margin-top:8px">${escHtml(mmVal('mmIntro'))}</div>` : '') +
    (mmVal('mmAddress') ? `<div class="phone-desc" style="margin-top:8px">📍 ${escHtml(mmVal('mmAddress'))}</div>` : '') +
    (mmVal('mmPhone') ? `<div class="phone-desc">📞 ${escHtml(mmVal('mmPhone'))}</div>` : '') +
    '</div>';
}
/** 图片上传：门头照走公开安全上传，证照走私有上传（仅后台可看） */
async function uploadMerchantImage(input, kind) {
  const f = input.files && input.files[0];
  input.value = '';
  if (!f) return;
  MM_UPLOADING += 1;
  document.getElementById('mmSaveHint').textContent = '图片上传中…';
  try {
    const dataBase64 = await new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(f);
    });
    const r = await post(kind === 'cover' ? '/api/admin/upload' : '/api/admin/upload/private', { dataBase64 });
    if (r.error || !r.url) return toast('上传失败：' + (r.error || '未知错误'), 'err');
    if (kind === 'cover') { mmSet('mmCoverUrl', r.url); syncMerchantThumb(); }
    else if (kind === 'license') mmSet('mmLicenseUrl', r.url);
    else mmSet('mmShopImgUrl', r.url);
    toast('图片已上传，保存后生效');
  } catch (e) { toast('上传失败：' + e.message, 'err'); }
  finally {
    MM_UPLOADING -= 1;
    if (!MM_UPLOADING) document.getElementById('mmSaveHint').textContent = '';
  }
}
/** 保存：新增走 create（带完整资料+账号），编辑走 update（白名单资料字段） */
async function saveMerchantModal() {
  if (MM_UPLOADING) return toast('图片还在上传，请稍候', 'err');
  const payload = {
    name: mmVal('mmName'), contact: mmVal('mmContact'), category: mmVal('mmCategory'),
    phone: mmVal('mmPhone'), address: mmVal('mmAddress'),
    lat: mmVal('mmLat') === '' ? null : Number(mmVal('mmLat')),
    lng: mmVal('mmLng') === '' ? null : Number(mmVal('mmLng')),
    businessHours: mmVal('mmBusinessHours'), intro: mmVal('mmIntro'), memberOffer: mmVal('mmMemberOffer'),
    coverUrl: mmVal('mmCoverUrl'), licenseImgUrl: mmVal('mmLicenseUrl'), shopImgUrl: mmVal('mmShopImgUrl'),
  };
  if (!payload.name) return toast('商家名称必填', 'err');
  const btn = document.getElementById('mmSaveBtn');
  btn.disabled = true;
  try {
    if (MD_CURRENT_ID) {
      const r = await post('/api/admin/merchants/update', { merchantId: MD_CURRENT_ID, ...payload });
      if (r.error) return toast('保存失败：' + r.error, 'err');
      toast(r.changed && r.changed.length ? '商家资料已保存' : '没有变更');
      closeMerchantModal();
    } else {
      const r = await post('/api/admin/merchants/create', {
        ...payload,
        username: mmVal('mmUsername'), password: document.getElementById('mmPassword').value,
        boundUserRef: mmVal('mmBoundUserRef'),
      });
      if (r.error) return toast('创建失败：' + r.error, 'err');
      document.getElementById('mchCreateResult').textContent = '创建成功，凭据见弹窗。';
      closeMerchantModal();
      showSecret('商家账号创建成功', [
        { label: '商家 ID', value: r.merchant.id },
        { label: '登录账号', value: r.merchant.username },
        { label: '初始密码', value: r.initialPassword },
      ], '请把「登录账号 + 初始密码」通过安全渠道转交商家，并提醒首次登录后立即改密。\n商家登录入口：微信打开「八方聚」小程序 → 底部「我的」→「商家服务」→「商家登录」；电脑端也可用浏览器打开 /merchant.html 登录。');
    }
    loadMerchants();
  } finally { btn.disabled = false; }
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
async function loadDailySettlement() {
  const id = document.getElementById('settleMerchantId').value.trim();
  const date = document.getElementById('settleDate').value;
  const el = document.getElementById('settleDailyResult');
  if (!id) { el.textContent = '请输入商家 ID'; return; }
  try {
    const d = await authed('/api/admin/merchants/daily-settlement?merchantId=' + encodeURIComponent(id) + (date ? '&date=' + encodeURIComponent(date) : '')).then((r) => r.json());
    if (d.error) { el.textContent = '查询失败：' + d.error; return; }
    const labels = { merchant_settle: '订单入账', merchant_rollback: '退款实际扣回', debt_offset: '订单入账冲抵挂账' };
    el.innerHTML = `<b>${escHtml(d.merchantId)}</b> · ${escHtml(d.date)}（北京时间）<br>订单入账 ${yuan(d.settledFen)} ｜退款实际扣回 ${yuan(d.recoveredFen)} ｜冲抵挂账 ${yuan(d.debtOffsetFen)}<br>当前可申请余额 ${yuan(d.currentBalanceFen)} ｜申请冻结 ${yuan(d.currentFrozenFen)} ｜当前挂账 ${yuan(d.currentDebtFen)}<br>` +
      (d.flows.map((f) => `${escHtml(f.orderId)} · ${escHtml(labels[f.type] || f.type)} · ${yuan(f.fen)} · ${escHtml(f.ts)}`).join('<br>') || '当日无相关流水') +
      '<br><span class="muted">按记账时间查询，不等同到账或当日应付款；退款不足部分可能形成挂账，须结合订单及历史人工对账。</span>';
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
        : `<button class="sm" data-act="payFeeBill" data-args="${escHtml(JSON.stringify([String(b.id)]))}">标记已收</button>`}</td>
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

async function bindMerchantUser(id) {
  const ref = prompt('绑定用户账号：输入该用户的邀请码 / 用户ID / 手机号。绑定后不可更换，一个用户只能绑一个商家。', '');
  if (ref === null || !ref.trim()) return;
  if (!confirm(`确认把商家 ${id} 绑定到用户「${ref.trim()}」？绑定后不可更换。`)) return;
  const r = await post('/api/admin/merchants/bind-user', { merchantId: String(id), userRef: ref.trim() });
  if (r.error) { toast('失败：' + r.error, 'err'); return; }
  toast('已绑定用户：' + ((r.boundUser && r.boundUser.displayName) || ''));
  loadMerchants();
}
async function resetPassword(id) {
  const pwd = prompt('设置新密码（留空自动生成，至少 6 位）：', '');
  if (pwd === null) return;
  if (!confirm(`确认重置商家 ${id} 的登录密码？其现有会话将立即失效，须用新密码重新登录。`)) return;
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
  if (!confirm(to === 'disabled'
    ? `确认为停用商家 ${id}？其登录与接口访问将立即失效。`
    : `确认重新启用商家 ${id}？启用后可正常登录经营。`)) return;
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


/** 商家审计查询（PR3）：弹窗账号区展示该商家最近操作留痕 */
async function loadMerchantAudit(id) {
  const el = document.getElementById('mmAuditList');
  if (!el) return;
  el.innerHTML = '<span class="muted">审计加载中…</span>';
  const list = await authed('/api/admin/merchants/audit?merchantId=' + encodeURIComponent(id)).then((r) => r.json()).catch(() => null);
  if (!Array.isArray(list)) { el.innerHTML = '<span class="muted">审计加载失败</span>'; return; }
  const ACT = { 'merchant.create': '建档', 'merchant.update': '编辑资料', 'merchant.status': '启停', 'merchant.reset_password': '重置密码', 'merchant.reset_token': '重置 token', 'merchant.bind_user': '绑定用户', 'merchant.license_backfill': '证照回填', 'merchant.entry_approved': '入驻通过', 'merchant.profile_change_approved': '资质变更通过' };
  el.innerHTML = '<b>操作审计（最近 ' + list.length + ' 条）</b>' + (list.map((e) =>
    `<div class="muted" style="font-size:12px;margin-top:4px">${escHtml(String(e.ts || '').slice(0, 16).replace('T', ' '))} · ${escHtml(ACT[e.action] || e.action)} · 操作者 ${escHtml(e.actor || '-')}${e.detail && e.detail.changes ? ' · 变更 ' + escHtml(Object.keys(e.detail.changes).join('、')) : ''}</div>`).join('')
    || '<div class="muted" style="font-size:12px;margin-top:4px">暂无记录</div>');
}

// 只读异常清单，避免把订单完成误认为货款已入账。
async function loadUnsettledOrders() {
  const el = document.getElementById('unsettledOrders');
  try {
    const response = await authed('/api/admin/merchants/unsettled-orders');
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '查询失败');
    el.innerHTML = `待核对 ${Number(data.count)} 单${data.truncated ? '（仅显示前 200 单）' : ''}` +
      (data.orders || []).map(o => `<div>订单 ${escHtml(o.orderId)} · 商家 ${escHtml(o.merchantId || '未归属')} · 完成 ${escHtml(o.doneAt || '未知')}${o.progressReview ? ' · 支付进度待核对' : ''}</div>`).join('');
  } catch (e) { el.textContent = (e && e.message) || '查询失败'; }
}
