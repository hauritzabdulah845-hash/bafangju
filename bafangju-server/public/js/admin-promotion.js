// 总账号只读查看用户的直属推广关系。
let promotionParent = '';
let promotionCurrentPage = 1;
let promotionTotalPages = 1;
let promotionRequest = 0;

async function loadPromotion() {
  const seq = ++promotionRequest;
  const tbody = document.querySelector('#promotionTable tbody');
  tbody.innerHTML = '<tr><td colspan="7">加载中…</td></tr>';
  document.getElementById('promotionPageInfo').textContent = '';
  document.getElementById('promotionPrev').disabled = true;
  document.getElementById('promotionNext').disabled = true;
  const params = new URLSearchParams({ page: String(promotionCurrentPage), q: document.getElementById('promotionQuery').value.trim() });
  if (promotionParent) params.set('parentId', promotionParent);
  try {
    const response = await authed('/api/admin/promotion-members?' + params.toString());
    const data = await response.json();
    if (seq !== promotionRequest) return;
    if (!response.ok || data.error) throw new Error(data.error || '请求失败');
    promotionCurrentPage = data.page;
    promotionTotalPages = data.totalPages;
    document.getElementById('promotionScope').textContent = data.parent
      ? `当前查看：${data.parent.displayName}（ID ${data.parent.id}）的直属人员`
      : '当前查看：全部用户';
    document.getElementById('promotionPageInfo').textContent = `共 ${data.total} 人，第 ${data.page} / ${data.totalPages} 页`;
    document.getElementById('promotionPrev').disabled = data.page <= 1;
    document.getElementById('promotionNext').disabled = data.page >= data.totalPages;
    tbody.innerHTML = data.items.map((u) => {
      const inviter = u.inviterId ? `${escHtml(u.inviterName || '用户不存在')}（ID ${escHtml(u.inviterId)}）` : '未绑定';
      const date = u.boundAt ? new Date(u.boundAt) : null;
      const time = date && !Number.isNaN(date.getTime()) ? escHtml(date.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })) : (u.inviterId ? '未知' : '—');
      return `<tr><td>${escHtml(u.id)}</td><td>${escHtml(u.displayName)}</td><td>${escHtml(u.inviteCode || '—')}</td><td>${inviter}</td><td>${time}</td><td>${u.directCount}</td><td><button class="sm ghost promotion-direct" data-id="${escHtml(u.id)}">查看直属</button></td></tr>`;
    }).join('') || '<tr><td colspan="7">没有匹配的用户</td></tr>';
    tbody.querySelectorAll('.promotion-direct').forEach((button) => {
      button.addEventListener('click', () => {
        promotionParent = button.dataset.id;
        promotionCurrentPage = 1;
        document.getElementById('promotionQuery').value = '';
        loadPromotion();
      });
    });
  } catch (error) {
    if (seq !== promotionRequest) return;
    tbody.innerHTML = `<tr><td colspan="7">加载失败：${escHtml(error.message)}</td></tr>`;
  }
}
function searchPromotion() { promotionCurrentPage = 1; loadPromotion(); }
function showAllPromotion() {
  promotionParent = '';
  promotionCurrentPage = 1;
  document.getElementById('promotionQuery').value = '';
  loadPromotion();
}
function promotionPage(step) {
  const next = promotionCurrentPage + step;
  if (next < 1 || next > promotionTotalPages) return;
  promotionCurrentPage = next;
  loadPromotion();
}
