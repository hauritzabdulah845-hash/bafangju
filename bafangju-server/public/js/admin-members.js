// admin-members.js —— 用户与推广（仅总账号）：用户列表 / 详情抽屉 / 超管改绑定
// 改绑定口径：仅影响改动后新订单分佣；等级/团长实时变化；原因必填，全审计（服务端校验为准）。
let MB_PAGE = 1;
let MB_PAGES = 1;
let MB_CURRENT_ID = '';
const MB_SELECTED = new Set(); // 批量改绑勾选（跨页保留，提交/重置时清空）

const mbTime = (t) => (t ? escHtml(String(t).slice(0, 16).replace('T', ' ')) : '-');
const mbAvatar = (u) => (u.avatarUrl
  ? `<img src="${escHtml(u.avatarUrl)}" alt="" style="width:30px;height:30px;border-radius:50%;object-fit:cover;vertical-align:middle;margin-right:8px;">`
  : `<span style="display:inline-flex;width:30px;height:30px;border-radius:50%;background:var(--accent-soft);color:var(--accent);align-items:center;justify-content:center;font-size:13px;font-weight:600;vertical-align:middle;margin-right:8px;">${escHtml(String(u.displayName || '用').slice(0, 1))}</span>`);

async function loadMembers() {
  const kw = document.getElementById('mbKeyword').value.trim();
  const hasInviter = document.getElementById('mbHasInviter').value;
  const isMerchant = document.getElementById('mbIsMerchant').value;
  const pageSize = document.getElementById('mbPageSize').value;
  const q = new URLSearchParams({ page: MB_PAGE, pageSize });
  if (kw) q.set('keyword', kw);
  if (hasInviter) q.set('hasInviter', hasInviter);
  if (isMerchant) q.set('isMerchant', isMerchant);
  const d = await authed('/api/admin/members?' + q.toString()).then((r) => r.json());
  if (d.error) { toast('加载失败：' + d.error, 'err'); return; }
  MB_PAGE = d.page; MB_PAGES = d.pages;
  document.getElementById('mbSummary').textContent = `共 ${d.total} 位用户`;
  document.getElementById('mbPageInfo').textContent = `第 ${d.page} / ${d.pages} 页`;
  document.getElementById('mbPrev').disabled = d.page <= 1;
  document.getElementById('mbNext').disabled = d.page >= d.pages;
  document.querySelector('#membersTable tbody').innerHTML = (d.list || []).map((u) => `<tr>
      <td><input type="checkbox" ${MB_SELECTED.has(String(u.id)) ? 'checked' : ''} data-change="toggleMemberSelect" data-args="${escHtml(JSON.stringify([String(u.id), '$checked']))}" aria-label="勾选用户 ${escHtml(u.id)}"></td>
      <td>${mbAvatar(u)}<b>${escHtml(u.displayName)}</b>${u.status === 'deleted' ? ' <span class="tag danger">已注销</span>' : ''}${u.financialReview ? ' <span class="tag danger">账目待核对</span>' : ''}
        <div class="muted" style="margin-left:38px;">ID ${escHtml(u.id)}${u.nickname && u.nickname !== u.displayName ? ' · ' + escHtml(u.nickname) : ''}${u.phoneMasked ? ' · ' + escHtml(u.phoneMasked) : ''}</div></td>
      <td>${u.inviteCode ? `<span class="tag blue">${escHtml(u.inviteCode)}</span>` : '<span class="muted">未生成</span>'}</td>
      <td>${u.inviter
        ? `<a href="#" data-act="showMember" data-id="${escHtml(u.inviter.id)}" style="color:var(--accent);text-decoration:none;">${escHtml(u.inviter.displayName)}</a><div class="muted">ID ${escHtml(u.inviter.id)}</div>`
        : '<span class="tag orange">无上级</span>'}</td>
      <td><b>${u.directCount}</b> / ${u.indirectCount}</td>
      <td>${yuan(u.paidTotalFen)}<div class="muted">${u.orderCount} 单</div></td>
      <td class="money">${yuan(u.commissionTotalFen)}</td>
      <td>${u.financialReview ? '<span class="warn">历史混合账本待核对</span>' : `${yuan(u.balanceFen)}<div class="muted">冻结 ${yuan(u.frozenFen)}${u.debtFen ? ' · <span class="warn">挂账 ' + yuan(u.debtFen) + '</span>' : ''}</div>`}</td>
      <td>${u.isMerchant ? `<span class="tag green">商家</span><div class="muted">${escHtml(u.merchantName || '')}</div>` : '<span class="muted">—</span>'}</td>
      <td class="muted">${mbTime(u.createdAt)}<div>活跃 ${mbTime(u.lastActiveAt)}</div></td>
      <td><button class="sm plain" data-act="showMember" data-id="${escHtml(u.id)}">详情</button></td>
    </tr>`).join('')
    || '<tr><td colspan="11"><div class="empty"><div class="e-icon">👥</div>没有符合条件的用户</div></td></tr>';
  mbBulkInfo();
}
function searchMembers() { MB_PAGE = 1; loadMembers(); }
function resetMemberSearch() {
  document.getElementById('mbKeyword').value = '';
  document.getElementById('mbHasInviter').value = '';
  document.getElementById('mbIsMerchant').value = '';
  searchMembers();
}
function memberPage(delta) {
  const next = Math.min(MB_PAGES, Math.max(1, MB_PAGE + delta));
  if (next === MB_PAGE) return;
  MB_PAGE = next;
  loadMembers();
}
function mbBulkInfo() {
  const el = document.getElementById('mbBulkInfo');
  if (el) el.textContent = MB_SELECTED.size
    ? `已勾选 ${MB_SELECTED.size} 人（单批最多 100 人，只影响新订单分佣）`
    : '未勾选用户（单批最多 100 人，只影响新订单分佣）';
}
function toggleMemberSelect(id, checked) {
  if (checked) MB_SELECTED.add(String(id)); else MB_SELECTED.delete(String(id));
  mbBulkInfo();
}
function toggleMemberCheckAll(checked) {
  document.querySelectorAll('#membersTable tbody input[type="checkbox"][data-change="toggleMemberSelect"]')
    .forEach((box) => {
      box.checked = !!checked;
      const args = JSON.parse(box.dataset.args || '[]');
      if (args[0]) toggleMemberSelect(args[0], !!checked);
    });
}
async function submitBulkRebind() {
  const ref = document.getElementById('mbBulkRef').value.trim();
  const reason = document.getElementById('mbBulkReason').value.trim();
  if (!MB_SELECTED.size) { toast('先勾选要改绑的用户', 'err'); return; }
  if (MB_SELECTED.size > 100) { toast('单批最多 100 人，请分批', 'err'); return; }
  if (!ref) { toast('填写新上级的邀请码或用户ID', 'err'); return; }
  if (!reason) { toast('改动原因必填', 'err'); return; }
  if (!confirm(`把勾选的 ${MB_SELECTED.size} 人全部改绑到「${ref}」名下？\n仅影响改动后新订单分佣，已结算佣金/提现不变，逐人留审计。`)) return;
  const r = await post('/api/admin/members/bulk-rebind', {
    userIds: [...MB_SELECTED], newInviterRef: ref, reason,
  });
  if (r.error) { toast('批量改绑失败：' + r.error, 'err'); return; }
  MB_SELECTED.clear();
  document.getElementById('mbBulkRef').value = '';
  document.getElementById('mbBulkReason').value = '';
  const all = document.getElementById('mbCheckAll');
  if (all) all.checked = false;
  toast(`已批量改绑 ${r.count} 人`);
  loadMembers();
}

// ---------- 用户详情抽屉 ----------
const MB_OST = { pending_pay: '待支付', paid: '已支付', shipped: '已发货', done: '已完成', refunded: '已退款', cancelled: '已取消' };
const MB_FLOW = {
  frozen: '佣金冻结', balance: '入余额', settle: '佣金结算', rollback: '退款扣回',
  withdraw_freeze: '提现冻结', withdraw_issue: '提现发放', withdraw_done: '提现完成',
  withdraw_confirm: '确认收款', withdraw_reject_refund: '驳回退回',
  withdraw_expire_refund: '超时退回', withdraw_submit_fail_refund: '打款失败退回',
  merchant_settle: '商家结算', merchant_clawback: '商家扣回',
};
const MB_WST = { pending_review: '待发放', approved: '发放中', issuing: '发放中', done: '已完成', rejected: '已驳回' };
const MB_TST = { transferred_pending_confirm: '待确认收款', confirmed: '已确认', expired_refunded: '超时退回', submit_failed: '提交失败' };
const MB_HIST = {
  'promotion.bind_referral': '绑定邀请人', 'promotion.admin_rebind': '超管改上级',
  'promotion.admin_bulk_rebind': '超管批量改上级',
  'promotion.admin_unbind': '超管解绑上级', 'merchant.bind_user': '商家绑定用户',
  'merchant.admin_unbind_user': '超管解绑商家',
};

function mbSection(title, inner) {
  return `<div style="margin-top:18px;"><div style="font-weight:600;font-size:13.5px;border-left:3px solid var(--accent);padding-left:8px;margin-bottom:6px;">${title}</div>${inner}</div>`;
}
function mbMiniTable(head, rows, empty) {
  if (!rows.length) return `<div class="muted" style="padding:6px 0;">${empty}</div>`;
  return `<table style="font-size:12px;"><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>`;
}
function mbPersonLink(p) {
  return `<a href="#" data-act="showMember" data-id="${escHtml(p.id)}" style="color:var(--accent);text-decoration:none;">${escHtml(p.displayName)}</a> <span class="muted">ID ${escHtml(p.id)}</span>${p.isMerchant ? ' <span class="tag green">商家</span>' : ''}${p.status === 'deleted' ? ' <span class="tag danger">已注销</span>' : ''}`;
}

// 推广关系树渲染：逐层缩进，截断/环明示，点名字跳到该用户详情
function mbTreeNodeHtml(n) {
  const indent = '　'.repeat(Math.min(n.depth, 8));
  const tags = `${n.isMerchant ? ' <span class="tag green">商家</span>' : ''}${n.status === 'deleted' ? ' <span class="tag danger">已注销</span>' : ''}${n.cycle ? ' <span class="tag danger">关系成环，已停止展开</span>' : ''}`;
  const stats = n.cycle ? '' : ` <span class="muted">直推 ${n.directCount} 人 · ${n.orderCount} 单 ${yuan(n.paidTotalFen)} · 累计佣金 ${yuan(n.commissionTotalFen)}</span>`;
  const trunc = n.truncatedChildren ? `<div class="muted" style="padding:2px 0;">${indent}　…还有 ${n.truncatedChildren} 位直推未展开（点该用户名字看其关系树）</div>` : '';
  return `<div style="padding:3px 0;">${indent}${n.depth ? '└ ' : ''}<a href="#" data-act="showMember" data-id="${escHtml(n.id)}" style="color:var(--accent);text-decoration:none;">${escHtml(n.displayName)}</a> <span class="muted">ID ${escHtml(n.id)}</span>${tags}${stats}</div>`
    + (n.children || []).map(mbTreeNodeHtml).join('') + trunc;
}
async function loadMemberTree(id) {
  const el = document.getElementById('mbTree');
  if (!el) return;
  try {
    const d = await authed('/api/admin/members/' + encodeURIComponent(id) + '/tree?depth=4').then((r) => r.json());
    if (MB_CURRENT_ID !== String(id)) return; // 已切到其他用户，丢弃过期结果
    const box = document.getElementById('mbTree');
    if (!box) return;
    if (d.error || !d.tree) { box.innerHTML = `<span class="warn">关系树加载失败：${escHtml(d.error || '未知错误')}</span>`; return; }
    box.innerHTML = mbTreeNodeHtml(d.tree)
      + (d.truncated ? `<div class="muted" style="margin-top:4px;">已展开 ${d.nodeCount} 个节点（向下 ${d.depth} 层），超出部分已在对应节点标注未展开人数。</div>` : '');
  } catch (e) {
    const box = document.getElementById('mbTree');
    if (box && MB_CURRENT_ID === String(id)) box.innerHTML = '<span class="warn">关系树加载失败，请关闭详情重试</span>';
  }
}

async function showMember(id) {
  const d = await authed('/api/admin/members/' + encodeURIComponent(id)).then((r) => r.json());
  if (d.error) { toast('加载详情失败：' + d.error, 'err'); return; }
  MB_CURRENT_ID = String(id);
  const u = d.user;
  const row = (k, v) => `<div class="kv"><div class="k">${k}</div><div class="v">${v}</div></div>`;
  document.getElementById('mbdTitle').textContent = `${u.displayName} · 用户详情`;
  const lv = d.level || {};
  const chainHtml = d.inviterChain.length
    ? d.inviterChain.map((p, i) => `<div style="padding:5px 0;">${'　'.repeat(i)}${i === 0 ? '上级' : '上' + (i + 1) + '级'}：${mbPersonLink(p)} <span class="muted">直推 ${p.directCount} 人</span></div>`).join('')
      + (d.chainCycle ? '<div class="warn">⚠ 关系链存在环（存量异常数据），请用改上级修正</div>' : '')
    : '<div class="muted">无上级（根节点）</div>';
  const downRows = (list) => list.map((p) => `<tr><td>${mbPersonLink(p)}<div class="muted">${mbTime(p.joinedAt)} 加入</div></td>
      <td>${p.orderCount} 单<br>${yuan(p.paidTotalFen)}</td><td class="money">${yuan(p.contributedFen)}</td><td>直推 ${p.directCount}</td></tr>`);
  document.getElementById('mbdBody').innerHTML =
    `<div style="display:flex;align-items:center;gap:4px;padding:6px 0 2px;">${mbAvatar(u)}<div>
       <b style="font-size:16px;">${escHtml(u.displayName)}</b>
       ${u.status === 'deleted' ? '<span class="tag danger">已注销</span>' : '<span class="tag green">正常</span>'}
       ${u.blacklisted ? '<span class="tag danger">黑名单</span>' : ''}
       ${u.isMerchant ? '<span class="tag accent">商家</span>' : ''}
       <div class="muted">ID ${escHtml(u.id)}${u.nickname && u.nickname !== u.displayName ? ' · 昵称 ' + escHtml(u.nickname) : ''}</div>
     </div></div>` +
    row('邀请码', u.inviteCode ? `<span class="tag blue">${escHtml(u.inviteCode)}</span>` : '未生成') +
    row('实名', u.realnamed ? `<span class="tag green">已实名</span> ${escHtml(u.realnameMasked)}` : '<span class="tag orange">未实名</span>') +
    row('手机号', u.phoneMasked ? escHtml(u.phoneMasked) : '未采集') +
    row('openid', u.openidTail ? escHtml(u.openidTail) : '-') +
    row('注册 / 绑定', `${mbTime(u.createdAt)} / ${u.boundAt ? mbTime(u.boundAt) : '未绑定'}`) +
    row('最近登录', mbTime(u.lastLoginAt)) +
    row('最近活跃', mbTime(u.lastActiveAt)) +
    row('等级', lv.level ? `<b>${escHtml(lv.level)} ${escHtml(lv.levelName || '')}</b> · 有效人数 ${lv.validUsers || 0} · 团队 ${lv.teamSize || 0} 人${lv.nextLevel ? ` · 距 ${escHtml(lv.nextLevel)} 还差 ${lv.remaining} 人` : ''}` : '-') +
    row('贡献值', String(d.contribution.weight || 0)) +
    row('商家绑定', d.merchant
      ? `<span class="tag green">已绑定</span> ${escHtml(d.merchant.name)}（ID ${escHtml(d.merchant.id)} · ${mbTime(d.merchant.boundUserAt)}）`
      : '<span class="muted">未绑定商家</span>') +
    `<div class="drawer-acts">
       <button class="sm" data-act="openRebind" data-id="${escHtml(u.id)}">${u.inviter ? '改上级' : '补绑上级'}</button>
       ${u.inviter ? `<button class="sm ghost" data-act="openUnbind" data-id="${escHtml(u.id)}">解绑上级</button>` : ''}
       ${d.merchant ? `<button class="sm ghost" data-act="openMerchantUnbind" data-id="${escHtml(d.merchant.id)}" data-p1="${escHtml(d.merchant.name)}">解绑商家</button>` : ''}
     </div>` +
    mbSection('上级链', chainHtml) +
    mbSection('推广关系树（向下 4 层）', '<div id="mbTree"><span class="muted">加载中…</span></div>') +
    mbSection(`直推好友（${d.directs.length} 人）`,
      mbMiniTable(['好友', '订单 / 消费', '给我贡献佣金', '其直推'], downRows(d.directs), '暂无直推好友')) +
    mbSection(`间推好友（${d.indirects.length} 人）`,
      mbMiniTable(['好友', '订单 / 消费', '给我贡献佣金', '其直推'], downRows(d.indirects), '暂无间推好友')) +
    mbSection('订单与消费', row('累计', `${d.orders.totalCount} 单 · ${yuan(d.orders.paidTotalFen)}`) +
      mbMiniTable(['订单', '状态', '实付', '时间'], d.orders.recent.map((o) => `<tr><td>#${escHtml(o.id)} ${escHtml(o.name)}<div class="muted">直推 ${escHtml(o.directUserId || '-')} / 间推 ${escHtml(o.indirectUserId || '-')} / 团长 ${escHtml(o.leaderUserId || '-')}</div></td>
        <td>${escHtml(MB_OST[o.status] || o.status)}</td><td>${yuan(o.paidFen)}</td><td class="muted">${mbTime(o.createdAt)}</td></tr>`), '暂无订单')) +
    mbSection('佣金收益',
      row('三角色累计', `直推 <b class="money">${yuan(d.commission.directFen)}</b> · 间推 <b class="money">${yuan(d.commission.indirectFen)}</b> · 团长 <b class="money">${yuan(d.commission.leaderFen)}</b>`) +
      (d.commission.financialReview
        ? row('账户', '<span class="warn">历史商家/用户同号混合账本待核对，余额与流水暂不展示，资金操作已拦截</span>')
        : row('账户', `用户账本 ${escHtml(d.commission.earningsAccountId || u.id)} · 余额 <b class="money">${yuan(d.commission.balanceFen)}</b> · 冻结 ${yuan(d.commission.frozenFen)} · 提现冻结 ${yuan(d.commission.withdrawFrozenFen)}${d.commission.debtFen ? ' · <span class="warn">挂账 ' + yuan(d.commission.debtFen) + '</span>' : ''}${d.commission.withdrawBlocked ? ' · <span class="warn">提现已封</span>' : ''}`)) +
      row('收款微信', d.commission.receiverBound ? '<span class="tag green">已绑定</span>' : '<span class="tag orange">未绑定</span>') +
      mbMiniTable(['流水', '金额', '时间'], d.commission.recentFlows.map((f) => `<tr><td>${escHtml(MB_FLOW[f.status] || f.status)}<div class="muted">${escHtml(f.ref)}</div></td>
        <td>${yuan(f.fen)}</td><td class="muted">${mbTime(f.ts)}</td></tr>`), '暂无收益流水')) +
    mbSection('提现记录',
      mbMiniTable(['提现单', '金额', '状态', '申请时间'], d.withdraws.map((w) => `<tr><td>#${escHtml(w.id)}</td><td>${yuan(w.fen)}</td>
        <td>${escHtml(MB_WST[w.status] || w.status)}</td><td class="muted">${mbTime(w.appliedAt)}</td></tr>`), '暂无提现申请') +
      (d.transfers.length ? mbMiniTable(['转账笔', '金额', '状态', '发放时间'], d.transfers.map((t) => `<tr><td>#${escHtml(t.id)}<div class="muted">提现单 #${escHtml(t.requestId)}</div></td>
        <td>${yuan(t.fen)}</td><td>${escHtml(MB_TST[t.status] || t.status)}</td><td class="muted">${mbTime(t.issuedAt)}</td></tr>`), '') : '')) +
    mbSection('绑定变更历史',
      mbMiniTable(['时间', '动作', '操作者 / 原因'], d.bindingHistory.map((h) => `<tr><td class="muted">${mbTime(h.ts)}</td>
        <td>${escHtml(MB_HIST[h.action] || h.action)}<div class="muted">${h.oldInviterId ? '原上级 ' + escHtml(h.oldInviterId) + ' → ' : ''}${h.newInviterId ? '新上级 ' + escHtml(h.newInviterId) : ''}${h.merchantId ? '商家 ' + escHtml(h.merchantId) : ''}</div></td>
        <td>${escHtml(h.actor || '-')}${h.reason ? '<div class="muted">' + escHtml(h.reason) + '</div>' : ''}</td></tr>`), '暂无绑定变更记录'));
  document.getElementById('memberDrawer').classList.add('on');
  loadMemberTree(id);
}

// ---------- 改绑定弹窗（改上级 / 解绑上级 / 商家解绑共用） ----------
let RB_CTX = null; // { kind: 'rebind'|'unbind'|'merchant-unbind', id }
const RB_IMPACT = '仅影响改动后新订单的分佣归属；已冻结/已结算佣金、提现与商家结算不变。等级有效人数与团队长归属会按新关系实时变化；绑定贡献值不补发、不扣回。';
function openRebindModal(ctx, title, desc, needRef) {
  RB_CTX = ctx;
  document.getElementById('rbTitle').textContent = title;
  document.getElementById('rbDesc').textContent = desc;
  document.getElementById('rbRefWrap').style.display = needRef ? '' : 'none';
  document.getElementById('rbRef').value = '';
  document.getElementById('rbReason').value = '';
  document.getElementById('rbErr').textContent = '';
  document.getElementById('rebindModal').style.display = 'flex';
}
function closeRebindModal() {
  document.getElementById('rebindModal').style.display = 'none';
  RB_CTX = null;
}
function openRebind(id) {
  openRebindModal({ kind: 'rebind', id: String(id) }, '改上级（超管）',
    '把该用户改绑到新上级名下。' + RB_IMPACT, true);
}
function openUnbind(id) {
  openRebindModal({ kind: 'unbind', id: String(id) }, '解绑上级（超管）',
    '解除该用户与当前上级的推广关系，之后其新订单的直推/间推份额归平台留存。' + RB_IMPACT, false);
}
function openMerchantUnbind(merchantId, merchantName) {
  openRebindModal({ kind: 'merchant-unbind', id: String(merchantId) }, '解绑商家绑定用户（超管）',
    `解除商家「${merchantName || merchantId}」与当前用户账号的关联。只解除关联，不转移商家余额/冻结/挂账，不影响已产生订单与佣金；解绑后可重新绑定其他用户。`, false);
}
async function submitRebind() {
  if (!RB_CTX) return;
  const reason = document.getElementById('rbReason').value.trim();
  const err = document.getElementById('rbErr');
  if (!reason) { err.textContent = '改动原因必填'; return; }
  let r;
  if (RB_CTX.kind === 'rebind') {
    const ref = document.getElementById('rbRef').value.trim();
    if (!ref) { err.textContent = '请填写新上级的邀请码或用户ID'; return; }
    r = await post(`/api/admin/members/${encodeURIComponent(RB_CTX.id)}/rebind`, { newInviterRef: ref, reason });
  } else if (RB_CTX.kind === 'unbind') {
    r = await post(`/api/admin/members/${encodeURIComponent(RB_CTX.id)}/unbind`, { reason });
  } else {
    r = await post('/api/admin/merchants/unbind-user', { merchantId: RB_CTX.id, reason });
  }
  if (r.error) { err.textContent = '失败：' + r.error; return; }
  const kind = RB_CTX.kind;
  closeRebindModal();
  toast(kind === 'merchant-unbind' ? '商家已解绑' : kind === 'unbind' ? '已解绑上级' : '已改绑上级');
  if (document.getElementById('pane-members').classList.contains('on')) loadMembers();
  if (document.getElementById('pane-merchants').classList.contains('on')) loadMerchants();
  if (MB_CURRENT_ID && document.getElementById('memberDrawer').classList.contains('on')) showMember(MB_CURRENT_ID);
}
