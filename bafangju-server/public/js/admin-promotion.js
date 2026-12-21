// 推广关系只读视图：搜索始终覆盖全部用户，选中后逐层查看直属成员。
let promotionPath = [];
let promotionRootQuery = '';
let promotionRootPage = 1;
let promotionCurrentPage = 1;
let promotionTotalPages = 1;
let promotionItems = [];
let promotionRequest = 0;

function promotionAvatar(name) {
  return escHtml(Array.from(String(name || '用户').trim())[0] || '用');
}
function promotionDetails(u) {
  const date = u.boundAt ? new Date(u.boundAt) : null;
  const time = date && !Number.isNaN(date.getTime())
    ? date.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
    : (u.inviterId ? '未知' : '—');
  const inviter = u.inviterId ? `${u.inviterName || '用户不存在'}（ID ${u.inviterId}）` : '未绑定';
  return `<details class="promotion-details"><summary>更多信息</summary><div class="promotion-details-body"><span>邀请码：${escHtml(u.inviteCode || '—')}</span><span>直属邀请人：${escHtml(inviter)}</span><span>绑定时间（北京时间）：${escHtml(time)}</span></div></details>`;
}
function renderPromotionPath() {
  const root = promotionPath.length
    ? '<button type="button" data-act="promotionCrumb" data-args=\'[-1]\'>全部用户</button>'
    : '<span class="current" aria-current="page">全部用户</span>';
  document.getElementById('promotionBreadcrumb').innerHTML = root + promotionPath.map((u, i) => {
    const label = `${escHtml(u.name)}（${escHtml(u.id)}）`;
    return ` <span aria-hidden="true">/</span> ${i === promotionPath.length - 1
      ? `<span class="current" aria-current="page">${label}</span>`
      : `<button type="button" data-act="promotionCrumb" data-args="${escHtml(JSON.stringify([i]))}">${label}</button>`}`;
  }).join('');
}
async function loadPromotion() {
  const seq = ++promotionRequest;
  const list = document.getElementById('promotionList');
  list.innerHTML = '<div class="promotion-empty">加载中…</div>';
  document.getElementById('promotionParent').hidden = true;
  document.getElementById('promotionTotal').textContent = '';
  document.getElementById('promotionPageInfo').textContent = '';
  document.getElementById('promotionPrev').disabled = true;
  document.getElementById('promotionNext').disabled = true;
  promotionItems = [];
  renderPromotionPath();
  const selected = promotionPath[promotionPath.length - 1];
  document.getElementById('promotionListTitle').textContent = selected ? '直属分享人员' : (promotionRootQuery ? '搜索结果' : '全部用户');
  document.getElementById('promotionListHint').textContent = selected ? '点击成员的「查看直属」继续向下查看' : '选择一位用户，查看其直属分享人员';
  const params = new URLSearchParams({ page: String(promotionCurrentPage) });
  if (selected) params.set('parentId', selected.id);
  else if (promotionRootQuery) params.set('q', promotionRootQuery);
  try {
    const response = await authed('/api/admin/promotion-members?' + params.toString());
    const data = await response.json();
    if (seq !== promotionRequest) return;
    if (!response.ok || data.error) throw new Error(data.error || '请求失败');
    promotionCurrentPage = data.page;
    promotionTotalPages = data.totalPages;
    promotionItems = data.items || [];
    const parentBox = document.getElementById('promotionParent');
    if (data.parent) {
      const p = data.parent;
      parentBox.innerHTML = `<div class="promotion-avatar" aria-hidden="true">${promotionAvatar(p.displayName)}</div><div class="promotion-parent-info"><div class="promotion-person-name">${escHtml(p.displayName)}</div><div class="promotion-person-id">用户 ID：${escHtml(p.id)}</div></div><span class="promotion-count">直属 ${Number(p.directCount) || 0} 人</span>`;
      parentBox.hidden = false;
    }
    document.getElementById('promotionTotal').textContent = `共 ${data.total} 人`;
    document.getElementById('promotionPageInfo').textContent = `第 ${data.page} / ${data.totalPages} 页`;
    document.getElementById('promotionPrev').disabled = data.page <= 1;
    document.getElementById('promotionNext').disabled = data.page >= data.totalPages;
    list.innerHTML = promotionItems.map((u, i) => `<div class="promotion-item"><div class="promotion-item-main"><div class="promotion-avatar" aria-hidden="true">${promotionAvatar(u.displayName)}</div><div class="promotion-person"><div class="promotion-person-name">${escHtml(u.displayName)}</div><div class="promotion-person-id">用户 ID：${escHtml(u.id)}</div></div><span class="promotion-count">直属 ${Number(u.directCount) || 0} 人</span><button type="button" class="sm ghost" data-act="promotionOpen" data-args="${escHtml(JSON.stringify([i]))}">查看直属</button></div>${promotionDetails(u)}</div>`).join('')
      || `<div class="promotion-empty">${selected ? '该用户暂无已绑定的直属分享人员' : '没有匹配的用户，请尝试其他搜索条件'}</div>`;
  } catch (error) {
    if (seq !== promotionRequest) return;
    list.innerHTML = `<div class="promotion-empty">加载失败：${escHtml(error.message)}，请重试。</div>`;
  }
}
function searchPromotion() {
  promotionPath = [];
  promotionRootQuery = document.getElementById('promotionQuery').value.trim();
  promotionRootPage = promotionCurrentPage = 1;
  return loadPromotion();
}
function showAllPromotion() {
  document.getElementById('promotionQuery').value = '';
  return searchPromotion();
}
function promotionOpen(index) {
  const user = promotionItems[index];
  if (!user) return;
  if (promotionPath.length) promotionPath[promotionPath.length - 1].page = promotionCurrentPage;
  else promotionRootPage = promotionCurrentPage;
  promotionPath.push({ id: String(user.id), name: user.displayName, page: 1 });
  promotionCurrentPage = 1;
  return loadPromotion();
}
function promotionCrumb(index) {
  if (index < -1 || index >= promotionPath.length - 1) return;
  promotionPath = promotionPath.slice(0, index + 1);
  promotionCurrentPage = promotionPath.length ? promotionPath[promotionPath.length - 1].page : promotionRootPage;
  document.getElementById('promotionQuery').value = promotionRootQuery;
  return loadPromotion();
}
function promotionPage(step) {
  const next = promotionCurrentPage + step;
  if (next < 1 || next > promotionTotalPages) return;
  promotionCurrentPage = next;
  return loadPromotion();
}
