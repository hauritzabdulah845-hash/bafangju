// admin-withdraw.js —— 提现管理；商家申请须人工审核。
async function loadWithdraws() {
  const data = await authed('/api/admin/withdraw/requests').then((r) => r.json());
  const list = data.requests || data;
  const receivers = data.receivers || {};
  const ST = { pending_review: ['待审核', ''], approved: ['发放中', 'blue'], issuing: ['发放中', 'blue'], done: ['已发起，请核对转账', 'blue'], rejected: ['驳回', 'danger'] };
  document.querySelector('#withdraws tbody').innerHTML = list.map((r) => {
    const [t, c] = ST[r.status] || [r.status, ''];
    const rec = receivers[r.userId];
    const bind = rec ? (rec.bound ? `<span class="tag green">已绑定</span> ${escHtml((rec.name || '') + ' ' + (rec.openid || '').slice(0, 8) + '…')}` : '<span class="tag danger">未绑定</span>') : '-';
    return `<tr><td class="muted">${escHtml(r.id)}</td><td>${escHtml(r.userId)}</td><td class="money">${yuan(r.fen)}</td><td><span class="tag ${escHtml(c)}">${escHtml(t)}</span></td><td>${yuan(r.remainingFen)}</td><td class="muted">${escHtml(r.appliedAt)}</td><td>${bind}</td>
      <td>${(r.status === 'pending_review' || (String(r.userId).startsWith('merchant:') && ['approved', 'issuing'].includes(r.status) && !r.merchantReviewedAt)) ? `<button class="sm" data-act="approve" data-id="${escHtml(r.id)}">通过</button>` : ''}${['pending_review', 'approved', 'issuing'].includes(r.status) ? ` <button class="sm ghost" data-act="rejectWithdraw" data-id="${escHtml(r.id)}">驳回</button>` : ''}</td></tr>`;
  }).join('') || '<tr><td colspan="8"><div class="empty"><div class="e-icon">💰</div>暂无提现申请</div></td></tr>';
}
async function loadTransfers() {
  const list = await authed('/api/admin/withdraw/transfers').then((r) => r.json());
  const TST = { transferred_pending_confirm: ['待确认收款', 'blue'], confirmed: ['已确认', 'green'], expired_refunded: ['超时退回', 'orange'], submit_failed: ['提交失败', 'danger'] };
  document.querySelector('#transfers tbody').innerHTML = list.map((t) => {
    const [st, sc] = t.status === 'transferred_pending_confirm' && ['unknown', 'submitting'].includes(t.dispatchState) ? ['提交结果待查', 'orange'] : t.status === 'transferred_pending_confirm' && t.dispatchState === 'queued' ? ['等待提交', 'blue'] : (TST[t.status] || [t.status, '']);
    return `<tr><td class="muted">${escHtml(t.id)}</td><td>${escHtml(t.requestId)}</td><td>${escHtml(t.userId)}</td><td class="money">${yuan(t.fen)}</td><td><span class="tag ${escHtml(sc)}">${escHtml(st)}</span></td>
      <td>${t.receiverOpenid ? escHtml((t.receiverName || '') + ' ' + t.receiverOpenid.slice(0, 8) + '…') : '<span class="tag danger">未绑定</span>'}</td>
      <td class="muted">${escHtml(t.issueDate)}</td><td class="muted">${escHtml(t.submitError || '-')}</td>
      <td>${t.status === 'submit_failed' && !t.receiverOpenid ? `<button class="sm ghost" data-act="prefillBind" data-id="${escHtml(t.userId)}">补登记</button>` : ''}</td></tr>`;
  }).join('') || '<tr><td colspan="9"><div class="empty"><div class="e-icon">🧾</div>暂无转账记录</div></td></tr>';
}
function prefillBind(userId) {
  document.getElementById('bindUser').value = userId;
  document.getElementById('bindUser').scrollIntoView({ behavior: 'smooth' });
}
async function bindReceiver() {
  const userId = document.getElementById('bindUser').value.trim();
  const openid = document.getElementById('bindOpenid').value.trim();
  const name = document.getElementById('bindName').value.trim();
  if (!userId || !openid) return toast('请填写用户 ID 与收款 openid', 'err');
  // 换绑复核（安全批）：二次确认 + 必填原因；服务端仅总账号可操作，实际换绑无原因一律拒绝。
  // 前端无法确知是否已绑定，统一按换绑口径确认，避免漏填。
  if (!confirm(`确认把用户 ${userId} 的提现收款人绑定/换绑为该 openid？\n换绑后提现将打到新收款微信，请核对无误（仅总账号可操作，全程留审计）。`)) return;
  const reason = prompt('绑定/换绑原因（必填，将写入审计日志）：');
  if (!reason || !reason.trim()) return toast('必须填写绑定/换绑原因', 'err');
  const r = await post('/api/admin/withdraw/bind-receiver', { userId, openid, name, reason: reason.trim() });
  r.error ? toast('失败：' + r.error, 'err') : toast(r.changed ? '换绑成功' : '绑定成功');
  if (!r.error) { document.getElementById('bindOpenid').value = ''; document.getElementById('bindName').value = ''; loadTransfers(); loadWithdraws(); }
}
async function retryTransfers() {
  const r = await post('/api/admin/jobs/retry-transfers', {});
  const ok = (r.results || []).filter((x) => x.retried).length;
  toast(`已重试 ${ok} 笔`);
  loadTransfers();
}
async function approve(id) {
  if (!confirm('确认已核对申请、退款挂账及收款人？通过后将按当前转账通道发起付款。')) return;
  const r = await post('/api/admin/withdraw/approve', { requestId: id });
  r.error ? toast('失败：' + r.error, 'err') : toast(`已审核：本次发起 ${yuan(r.issuedFen)}，待处理 ${yuan(r.deferredFen)}；以转账记录及微信处理结果为准`);
  loadWithdraws(); loadOverview();
}
async function rejectWithdraw(id) {
  const note = prompt('驳回原因（必填，未发放金额将退回用户可提现余额）：');
  if (!note) return;
  const r = await post('/api/admin/withdraw/reject', { requestId: id, note });
  r.error ? toast('失败：' + r.error, 'err') : toast(`已驳回：退回 ${yuan(r.refundFen)}`);
  loadWithdraws(); loadOverview();
}

