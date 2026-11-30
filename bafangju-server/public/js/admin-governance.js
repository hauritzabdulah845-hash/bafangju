// admin-governance.js —— 合规开关 + 风控（黑名单 / 申诉 / 循环免单预警（历史 FREE 单））
// ==================== 合规开关 ====================
async function loadSwitches() {
  const el = document.getElementById('switches');
  if (!el) return;
  el.textContent = '正在读取开关状态…';
  try {
    const response = await authed('/api/admin/switches');
    const data = await response.json();
    if (!response.ok || !Array.isArray(data.switches)) throw new Error(data.error || '读取失败');
    el.innerHTML = data.switches.map((item) => {
      const control = item.editable && data.canEdit
        ? `<input type="checkbox" ${item.configured ? 'checked' : ''} onchange="setSwitch('${escHtml(item.key)}', this.checked)">`
        : `<input type="checkbox" ${item.configured ? 'checked' : ''} disabled>`;
      const status = item.blocked ? '安全暂停' : (item.effective ? '开启' : '关闭');
      return `<div style="padding:10px 0;border-bottom:1px solid #eee"><label class="switch-item">${control} <b>${escHtml(item.label)}</b></label>
        <div class="muted">配置：${item.configured ? '开启' : '关闭'} · 开关生效：${status}${item.editable && !data.canEdit ? ' · 无修改权限' : ''}</div>
        <div class="muted">${escHtml(item.description)} ${escHtml(item.reason || '')}</div></div>`;
    }).join('');
  } catch (e) {
    el.textContent = '开关状态读取失败，请检查权限或重试：' + (e.message || '未知错误');
  }
}
async function setSwitch(key, value) {
  if (!confirm(`确认${value ? '开启' : '关闭'}「${S[key] || (key === 'withdrawEnabled' ? '普通提现申请' : key)}」？生产安全暂停仍优先。`)) { await loadSwitches(); return; }
  try {
    const r = await post('/api/admin/switches', { key, value });
    if (r.error) toast('修改失败：' + r.error, 'err');
    else toast('配置已保存，请核对实际状态');
  } catch (_) { toast('修改结果未知，请刷新核对', 'err'); }
  await loadSwitches();
}

// ==================== 风控 ====================
async function loadRisk() {
  const bl = await authed('/api/admin/risk/blacklist').then((r) => r.json());
  document.querySelector('#blacklist tbody').innerHTML = bl.map((b) =>
    `<tr><td>${escHtml(b.userId)}</td><td>${escHtml(b.reason || '')}</td><td class="muted">${escHtml(b.blockedAt)}</td></tr>`).join('')
    || '<tr><td colspan="3"><div class="empty">黑名单为空</div></td></tr>';
  await loadAppeals();
  const al = await authed('/api/admin/risk/alerts').then((r) => r.json());
  document.querySelector('#alerts tbody').innerHTML = al.map((a) =>
    `<tr><td class="muted">${escHtml(a.ts)}</td><td>${escHtml(a.userId)}</td><td>${a.freeCount}</td><td>${a.type === 'loop_free_order' ? '重复免单预警（历史）' : escHtml(a.type)}</td></tr>`).join('')
    || '<tr><td colspan="4"><div class="empty">暂无预警</div></td></tr>';
}
/** 用户申诉表单独刷新（风控中心的「用户申诉」卡片刷新按钮） */
async function loadAppeals() {
  const ap = await authed('/api/admin/risk/appeals').then((r) => r.json());
  document.querySelector('#appeals tbody').innerHTML = ap.map((a) => {
    // 申诉内容没有固定长度，原渲染撑得整行特别高；截断到 32 字 + hover title
    const contentFull = escHtml(a.content || '');
    const contentShort = contentFull.length > 32 ? contentFull.slice(0, 32) + '…' : contentFull;
    return `<tr>
      <td class="muted">${a.id}</td><td>${escHtml(a.userId)}</td><td>${escHtml(a.targetType)}</td>
      <td style="max-width:260px"><span title="${contentFull}">${contentShort}</span></td>
      <td><span class="tag ${a.status === 'accepted' ? 'green' : a.status === 'rejected' ? 'danger' : 'blue'}">${a.status === 'open' ? '待处理' : a.status === 'accepted' ? '已受理' : '已驳回'}</span></td>
      <td>${a.status === 'open' ? `<button class="sm" data-act="resolveAppeal" data-id="${escHtml(a.id)}" data-p1="true">受理</button> <button class="sm ghost" data-act="resolveAppeal" data-id="${escHtml(a.id)}" data-p1="false">驳回</button>` : escHtml(a.note || '')}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="6"><div class="empty">暂无申诉</div></td></tr>';
}
async function addBlacklist() {
  const userId = document.getElementById('blUser').value.trim();
  if (!userId) return toast('请输入用户ID', 'err');
  const r = await post('/api/admin/risk/blacklist', { userId, blocked: true, reason: document.getElementById('blReason').value });
  if (r.error) return toast('失败：' + r.error, 'err');
  toast('已拉黑'); loadRisk();
}
async function removeBlacklist() {
  const userId = document.getElementById('blUser').value.trim();
  if (!userId) return toast('请输入用户ID', 'err');
  const r = await post('/api/admin/risk/blacklist', { userId, blocked: false });
  if (r.error) return toast('失败：' + r.error, 'err');
  toast('已解封'); loadRisk();
}
async function resolveAppeal(id, accepted) {
  const note = accepted ? '' : prompt('驳回原因（可选）') || '';
  const r = await post('/api/admin/risk/appeals/resolve', { appealId: String(id), accepted, note });
  if (r.error) return toast('失败：' + r.error, 'err');
  toast(accepted ? '已受理' : '已驳回'); loadRisk();
}
async function runRiskScan() {
  const r = await post('/api/admin/jobs/risk-scan', {});
  if (r.error) return toast('失败：' + r.error, 'err');
  toast(`识别出 ${(r.alerts || []).length} 个预警用户`); loadRisk();
}

