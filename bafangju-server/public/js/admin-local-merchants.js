// admin-local-merchants.js —— 本地生活商户管理（独立账号/门店资料/优惠）
'use strict';
let LOCAL_MERCHANT_ROWS = [];
const lmValue = (id) => document.getElementById(id).value.trim();
const lmSet = (id, value) => { document.getElementById(id).value = value == null ? '' : String(value); };

let LOCAL_APPLICATION_ROWS = [];
let LOCAL_APPLICATION_FILTER = 'pending_review';
const LM_APP_STATUS = {
  pending_review: '<span class="tag">待审核</span>',
  approved: '<span class="tag green">已通过</span>',
  rejected: '<span class="tag danger">已拒绝</span>',
};
async function loadLocalApplications() {
  try {
    LOCAL_APPLICATION_ROWS = await authed('/api/admin/local-merchants/applications').then((r) => r.json());
    if (!Array.isArray(LOCAL_APPLICATION_ROWS)) LOCAL_APPLICATION_ROWS = [];
    const pending = LOCAL_APPLICATION_ROWS.filter((a) => a.status === 'pending_review').length;
    const countEl = document.getElementById('lmAppPendingCount');
    if (countEl) countEl.textContent = pending ? `（${pending}）` : '';
    const badge = document.getElementById('badge-localMerchants');
    if (badge) { badge.textContent = pending; badge.classList.toggle('zero', !pending); }
    const rows = LOCAL_APPLICATION_FILTER
      ? LOCAL_APPLICATION_ROWS.filter((a) => a.status === LOCAL_APPLICATION_FILTER)
      : LOCAL_APPLICATION_ROWS;
    const fmtTime = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 16) : '—');
    document.querySelector('#localApplicationsTable tbody').innerHTML = rows.map((a) => `
      <tr>
        <td>${escHtml(fmtTime(a.appliedAt))}${a.reviewedAt ? `<div class="muted">审核 ${escHtml(fmtTime(a.reviewedAt))}${a.reviewedBy ? ' · ' + escHtml(a.reviewedBy) : ''}</div>` : ''}</td>
        <td>${escHtml(a.name)}<div class="muted">${escHtml(a.category || '—')}</div></td>
        <td>${escHtml(a.contact || '—')}<div class="muted">${escHtml(a.phone || '—')}</div></td>
        <td>${escHtml(a.address || '—')}${a.intro ? `<div class="muted">${escHtml(a.intro)}</div>` : ''}</td>
        <td>${LM_APP_STATUS[a.status] || escHtml(a.status)}${a.status === 'rejected' && a.reviewReason ? `<div class="muted">${escHtml(a.reviewReason)}</div>` : ''}</td>
        <td>${a.status === 'pending_review' ? `
          <button class="sm plain" data-act="reviewLocalApplication" data-id="${escHtml(a.id)}" data-p1="true">通过</button>
          <button class="sm ghost" data-act="reviewLocalApplication" data-id="${escHtml(a.id)}" data-p1="false">拒绝</button>`
        : '<span class="muted">已处理</span>'}</td>
      </tr>`).join('') || '<tr><td colspan="6"><div class="empty">暂无入驻申请</div></td></tr>';
  } catch (e) { toast('入驻申请加载失败：' + e.message, 'err'); }
}
function filterLocalApplications(status) {
  LOCAL_APPLICATION_FILTER = status || '';
  loadLocalApplications();
}
async function reviewLocalApplication(id, approved) {
  const a = LOCAL_APPLICATION_ROWS.find((row) => String(row.id) === String(id));
  let reason = '';
  if (approved) {
    if (!confirm(`确认通过「${a ? a.name : id}」的入驻申请？通过后商户凭手机号+自设密码登录商户端。`)) return;
  } else {
    reason = prompt('请填写拒绝原因（必填，商户查询状态时可见）');
    if (reason === null) return;
    if (!reason.trim()) return toast('拒绝必须填写原因', 'err');
  }
  const result = await post('/api/admin/local-merchants/applications/review',
    { applicationId: id, approved: !!approved, reason: reason.trim() });
  if (result.error) return toast('审核失败：' + result.error, 'err');
  toast(approved ? '已通过，商户可凭手机号登录商户端' : '已拒绝，商户可修改后重新申请');
  await loadLocalMerchants();
}
async function loadLocalMerchants() {
  loadLocalApplications();
  try {
    LOCAL_MERCHANT_ROWS = await authed('/api/admin/local-merchants').then((r) => r.json());
    const body = document.querySelector('#localMerchantsTable tbody');
    body.innerHTML = LOCAL_MERCHANT_ROWS.map((m) => `
      <tr>
        <td>${m.coverUrl ? `<img class="thumb" src="${escHtml(m.coverUrl)}" alt="店招照片">` : '<span class="tag danger">未上传店招</span>'}</td>
        <td>${escHtml(m.name)}<div class="muted">${escHtml(m.id)}</div></td>
        <td>${escHtml(m.category || '—')}<div class="muted">${escHtml(m.address || '—')}</div></td>
        <td>${Number(m.discountPercent) > 0 ? `<span style="white-space:nowrap">到店优惠 ${Number(m.discountPercent)}%</span>` : ''}${m.memberOffer ? `<div class="muted">${escHtml(m.memberOffer)}</div>` : (Number(m.discountPercent) > 0 ? '' : '尚未发布优惠')}</td>
        <td>${escHtml(m.username || '未开通')}<div class="muted">${m.credentialReady ? '可登录' : '待设置密码'}</div></td>
        <td><span class="tag ${m.status === 'active' ? 'green' : 'danger'}">${m.status === 'active' ? '展示中' : '已停用'}</span></td>
        <td>
          <button class="sm plain" data-act="editLocalMerchant" data-id="${escHtml(m.id)}">编辑</button>
          <button class="sm ghost" data-act="toggleLocalMerchant" data-id="${escHtml(m.id)}" data-p1="${escHtml(m.status)}">${m.status === 'active' ? '停用' : '启用'}</button>
          ${m.username ? `<button class="sm ghost" data-act="resetLocalMerchantPassword" data-id="${escHtml(m.id)}">重置登录密码</button>` : '<span class="muted">先编辑填写独立账号</span>'}
        </td>
      </tr>`).join('') || '<tr><td colspan="7"><div class="empty">暂无本地生活商户</div></td></tr>';
  } catch (e) { toast('本地生活商户加载失败：' + e.message, 'err'); }
}
function clearLocalMerchantForm() {
  ['localMerchantId', 'lmName', 'lmUsername', 'lmPassword', 'lmCategory', 'lmPhone', 'lmHours',
    'lmAddress', 'lmLat', 'lmLng', 'lmIntro', 'lmOffer', 'lmDiscountPercent'].forEach((id) => lmSet(id, ''));
  const button = document.querySelector('[data-act="saveLocalMerchant"]');
  if (button) button.textContent = '新增本地生活商户';
}
function editLocalMerchant(id) {
  const m = LOCAL_MERCHANT_ROWS.find((row) => String(row.id) === String(id));
  if (!m) return toast('商户资料已更新，请刷新列表', 'err');
  lmSet('localMerchantId', m.id); lmSet('lmName', m.name); lmSet('lmUsername', m.username);
  lmSet('lmPassword', ''); lmSet('lmCategory', m.category); lmSet('lmPhone', m.phone);
  lmSet('lmHours', m.businessHours); lmSet('lmAddress', m.address); lmSet('lmLat', m.lat); lmSet('lmLng', m.lng);
  lmSet('lmIntro', m.intro); lmSet('lmOffer', m.memberOffer);
  lmSet('lmDiscountPercent', Number(m.discountPercent) > 0 ? m.discountPercent : '');
  document.querySelector('[data-act="saveLocalMerchant"]').textContent = '保存本地生活商户';
  document.getElementById('lmName').focus();
}
async function saveLocalMerchant() {
  const id = lmValue('localMerchantId');
  const payload = {
    name: lmValue('lmName'), username: lmValue('lmUsername'), category: lmValue('lmCategory'),
    phone: lmValue('lmPhone'), businessHours: lmValue('lmHours'), address: lmValue('lmAddress'),
    lat: lmValue('lmLat') === '' ? null : Number(lmValue('lmLat')),
    lng: lmValue('lmLng') === '' ? null : Number(lmValue('lmLng')),
    intro: lmValue('lmIntro'), memberOffer: lmValue('lmOffer'), discountPercent: lmValue('lmDiscountPercent'),
  };
  const password = lmValue('lmPassword');
  if (password) payload.password = password;
  if (!payload.name) return toast('门店名称必填', 'err');
  if (!id && !payload.username) return toast('请填写独立的本地生活商户账号', 'err');
  try {
    const result = await post(id ? '/api/admin/local-merchants/update' : '/api/admin/local-merchants/create',
      id ? { localMerchantId: id, ...payload } : payload);
    if (result.error) return toast('保存失败：' + result.error, 'err');
    if (result.initialPassword) showSecret(id ? '商户登录凭据已重置' : '本地生活商户已创建', [
      { label: '商户端登录账号', value: result.merchant.username },
      { label: '初始密码', value: result.initialPassword },
    ], '请通过安全渠道交付。商户登录后只可维护本地生活门店资料；与电商商家账号完全分开。');
    toast(id ? '本地生活商户资料已保存' : '本地生活商户已创建');
    clearLocalMerchantForm();
    await loadLocalMerchants();
  } catch (e) { toast('保存失败：' + e.message, 'err'); }
}
async function toggleLocalMerchant(id, status) {
  const next = status === 'active' ? 'disabled' : 'active';
  const result = await post('/api/admin/local-merchants/status', { localMerchantId: id, status: next });
  if (result.error) return toast(result.error, 'err');
  toast(next === 'active' ? '商户已启用' : '商户已停用');
  loadLocalMerchants();
}
async function resetLocalMerchantPassword(id) {
  const result = await post('/api/admin/local-merchants/reset-password', { localMerchantId: id });
  if (result.error) return toast(result.error, 'err');
  showSecret('本地生活商户登录凭据已重置', [
    { label: '商户端登录账号', value: result.username },
    { label: '初始密码', value: result.initialPassword },
  ], '该账号只登录本地生活商户端，不影响电商商家账号。');
  loadLocalMerchants();
}
