// admin-local-merchants.js —— 本地生活商户管理（独立账号/门店资料/优惠）
'use strict';
let LOCAL_MERCHANT_ROWS = [];
const lmValue = (id) => document.getElementById(id).value.trim();
const lmSet = (id, value) => { document.getElementById(id).value = value == null ? '' : String(value); };

// 店招/相册表单状态：上传走后台现有 /api/admin/upload 通道（含内容安全检测），
// 保存时随表单提交 coverUrl/galleryUrls；移除即清空/删单张，保存后生效。
let LM_COVER_URL = '';
let LM_GALLERY_URLS = [];
let LM_IMAGE_BUSY = false;
let LM_FORM_VERSION = 0; // 切换编辑对象/清空时递增，迟到的上传结果不得落到别的商户表单
function renderLocalMerchantImages() {
  const preview = document.getElementById('lmCoverPreview');
  const empty = document.getElementById('lmCoverEmpty');
  const pickBtn = document.getElementById('lmCoverPickBtn');
  const removeBtn = document.getElementById('lmCoverRemoveBtn');
  if (preview) { preview.src = LM_COVER_URL || ''; preview.style.display = LM_COVER_URL ? '' : 'none'; }
  if (empty) empty.style.display = LM_COVER_URL ? 'none' : 'flex';
  if (pickBtn) pickBtn.textContent = LM_COVER_URL ? '更换店招' : '＋ 上传店招';
  if (removeBtn) removeBtn.style.display = LM_COVER_URL ? '' : 'none';
  const list = document.getElementById('lmGalleryList');
  if (list) {
    list.innerHTML = LM_GALLERY_URLS.map((url, i) => `
      <div class="detail-image-item"><img src="${escHtml(url)}" alt="门店相册 ${i + 1}">
        <span>第 ${i + 1} 张</span>
        <button type="button" class="sm plain" data-act="removeLocalMerchantGallery" data-id="${i}">移除</button></div>`).join('');
  }
  const count = document.getElementById('lmGalleryCount');
  if (count) count.textContent = LM_GALLERY_URLS.length ? `（已上传 ${LM_GALLERY_URLS.length} 张）` : '（尚未上传）';
  const galleryBtn = document.getElementById('lmGalleryPickBtn');
  if (galleryBtn) galleryBtn.disabled = LM_GALLERY_URLS.length >= 9;
}
function pickLocalMerchantCover() {
  const el = document.getElementById('lmCoverFile');
  if (el) el.click();
}
function removeLocalMerchantCover() {
  LM_COVER_URL = '';
  renderLocalMerchantImages();
  toast('店招已移除，保存后生效');
}
function pickLocalMerchantGallery() {
  const el = document.getElementById('lmGalleryFiles');
  if (el) el.click();
}
function removeLocalMerchantGallery(index) {
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= LM_GALLERY_URLS.length) return;
  LM_GALLERY_URLS.splice(i, 1);
  renderLocalMerchantImages();
  toast('相册照片已移除，保存后生效');
}
async function lmUploadImage(file) {
  const dataBase64 = await new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => reject(new Error('图片读取失败'));
    fr.readAsDataURL(file);
  });
  const up = await post('/api/admin/upload', { dataBase64 });
  if (!up || up.error || !up.url) throw new Error((up && up.error) || '上传失败');
  return up.url;
}
async function uploadLocalMerchantCover(input) {
  const file = input.files && input.files[0];
  input.value = '';
  if (!file || LM_IMAGE_BUSY) return;
  if (file.size > 4 * 1024 * 1024) return toast('图片不能超过 4MB', 'err');
  const version = LM_FORM_VERSION;
  LM_IMAGE_BUSY = true;
  try {
    const url = await lmUploadImage(file);
    if (version !== LM_FORM_VERSION) return;
    LM_COVER_URL = url;
    renderLocalMerchantImages();
    toast('店招已上传，保存后生效');
  } catch (e) { toast('店招上传失败：' + (e.message || '网络异常'), 'err'); }
  finally { LM_IMAGE_BUSY = false; }
}
async function uploadLocalMerchantGallery(input) {
  const files = Array.from(input.files || []);
  input.value = '';
  if (!files.length || LM_IMAGE_BUSY) return;
  if (files.length + LM_GALLERY_URLS.length > 9) return toast('门店相册最多 9 张', 'err');
  if (files.some((f) => f.size > 4 * 1024 * 1024)) return toast('每张图片不能超过 4MB', 'err');
  const version = LM_FORM_VERSION;
  LM_IMAGE_BUSY = true;
  try {
    for (const file of files) {
      const url = await lmUploadImage(file);
      if (version !== LM_FORM_VERSION) return;
      if (!LM_GALLERY_URLS.includes(url)) LM_GALLERY_URLS.push(url);
      renderLocalMerchantImages();
    }
    toast('相册照片已上传，保存后生效');
  } catch (e) { toast('相册上传失败：' + (e.message || '网络异常') + '；已成功上传的已保留', 'err'); }
  finally { LM_IMAGE_BUSY = false; }
}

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
        <td>${m.coverUrl ? `<img class="thumb" src="${escHtml(m.coverUrl)}" alt="店招照片">` : '<span class="tag danger">未上传店招</span>'}${Array.isArray(m.galleryUrls) && m.galleryUrls.length ? `<div class="muted">相册 ${m.galleryUrls.length} 张</div>` : ''}</td>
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
  LM_FORM_VERSION++;
  ['localMerchantId', 'lmName', 'lmUsername', 'lmPassword', 'lmCategory', 'lmPhone', 'lmHours',
    'lmAddress', 'lmLat', 'lmLng', 'lmIntro', 'lmOffer', 'lmDiscountPercent'].forEach((id) => lmSet(id, ''));
  LM_COVER_URL = '';
  LM_GALLERY_URLS = [];
  renderLocalMerchantImages();
  const button = document.querySelector('[data-act="saveLocalMerchant"]');
  if (button) button.textContent = '新增本地生活商户';
}
function editLocalMerchant(id) {
  const m = LOCAL_MERCHANT_ROWS.find((row) => String(row.id) === String(id));
  if (!m) return toast('商户资料已更新，请刷新列表', 'err');
  LM_FORM_VERSION++;
  LM_COVER_URL = m.coverUrl || '';
  LM_GALLERY_URLS = Array.isArray(m.galleryUrls) ? [...m.galleryUrls] : [];
  renderLocalMerchantImages();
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
    coverUrl: LM_COVER_URL, galleryUrls: [...LM_GALLERY_URLS],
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
