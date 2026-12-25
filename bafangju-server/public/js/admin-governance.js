// admin-governance.js —— 合规开关 + 风控（黑名单 / 申诉 / 循环免单预警（历史 FREE 单））
// ==================== 合规开关 ====================
const SWITCH_DESCS = {
  financialSafetyHold: '开启后暂停新提现、待发及失败笔重试、商家货款结算和各类分红发放；不撤回已提交微信的转账，请逐笔查单对账。解除后未结商家订单须核对补结。',
  indirectEnabled: '开启后允许间接邀请产生分佣（默认关闭，保持合规）',
  dividendEnabled: '控制排队分红功能是否对用户开放',
  quarterEnabled: '控制季度分红资格与发放流程',
  levelQuarterRewardEnabled: '默认关：关闭期间等级（团队长）佣金不产生、不入池、不记应计，季度分红不发放，开启后不补发关闭期间的；直推佣金与排队分红不受影响。平台盈利后再开启。',
  adTaskEnabled: '微信流量主开通后开启；关闭时仅展示站内任务',
  downgradeMode: '应急降级开关：开启后暂停非核心营销功能，保障基础下单',
};

function setToggleUi(inputId, pillId, checked) {
  const inp = document.getElementById(inputId);
  if (inp) inp.checked = !!checked;
  const pill = document.getElementById(pillId);
  if (pill) {
    pill.textContent = checked ? '已开启' : '已关闭';
    pill.className = 'sw-pill' + (checked ? ' on' : '');
  }
}

/** 分佣合规生效值只读展示（安全批第 7 项）：数据来自 GET /api/admin/switches 的 compliance
 *  （服务端按生效值评估，与启动断言同一口径）；偏离合规默认的项标红并注明基线。 */
function renderCompliance(compliance) {
  const el = document.getElementById('complianceView');
  if (!el) return;
  if (!compliance || !compliance.effective) {
    el.innerHTML = '<div class="empty">合规生效值暂不可用（接口未返回 compliance）</div>';
    return;
  }
  const eff = compliance.effective;
  const base = compliance.baseline || {};
  const pct = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '缺失' : (Number(v) * 100).toFixed(2).replace(/\.?0+$/, '') + '%');
  const row = (title, key, valueHtml, deviated, desc) => `<div class="sw-row">
      <div class="sw-info">
        <div class="sw-title">${escHtml(title)} <span class="sw-key">${escHtml(key)}</span></div>
        <div class="sw-desc">${escHtml(desc)}</div>
      </div>
      <div class="sw-ctrl"><span class="tag ${deviated ? 'danger' : 'green'}">${deviated ? '偏离合规默认' : '符合合规默认'}</span><span>${valueHtml}</span></div>
    </div>`;
  const planRow = (title, key, plan, baselinePlan, desc) => {
    const labels = { platform: '平台', leader: '团队长', direct: '直推', indirect: '间推' };
    const parts = Object.keys(labels).map((role) => {
      const v = plan ? plan[role] : null;
      const bad = baselinePlan && (v === null || v === undefined || Math.abs(Number(v) - baselinePlan[role]) > 1e-9);
      const text = `${labels[role]} ${pct(v)}` + (bad ? `（默认 ${pct(baselinePlan[role])}）` : '');
      return bad ? `<span class="tag danger">${escHtml(text)}</span>` : escHtml(text);
    });
    const deviated = !!baselinePlan && Object.keys(labels).some((role) => {
      const v = plan ? plan[role] : null;
      return v === null || v === undefined || Math.abs(Number(v) - baselinePlan[role]) > 1e-9;
    });
    return row(title, key, parts.join(' · '), deviated, desc);
  };
  const planBDeviated = eff.commissionPlanBEffective !== (base.commissionPlanBEffective || false);
  el.innerHTML = [
    planRow('分佣方案 A（商品线）', 'commissionPlanA', eff.commissionPlanA, base.commissionPlanA,
      '合规默认：平台 10% / 直推 70% / 间推 20% / 团队长 0%'),
    row('间推奖励', 'indirectReferralEnabled',
      escHtml(eff.indirectReferralEnabled ? '已开启' : '已关闭'),
      eff.indirectReferralEnabled !== (base.indirectReferralEnabled || false),
      '合规默认关闭，关闭期间间推份额转排队分红池'),
    planRow('分佣方案 B（联盟线）', 'commissionPlanB', eff.commissionPlanB, null,
      '联盟券/次卡核销分佣比例（仅费率 >0 时生效）'),
    row('方案 B 是否生效', 'couponServiceFeeRate / verificationServiceFeeRate',
      escHtml(eff.commissionPlanBEffective
        ? `已生效（券费率 ${pct(eff.couponServiceFeeRate)} · 核销费率 ${pct(eff.verificationServiceFeeRate)}）`
        : '未生效（双费率均为 0，纯导流不分佣）'),
      planBDeviated,
      '合规默认不生效：联盟线免费导流，核销不产生服务费与分佣'),
  ].join('');
}

async function loadSwitches() {
  // 开关改读鉴权接口（/api/home 已白名单化，不再下发内部配置）
  const sw = await authed('/api/admin/switches').then((r) => r.json());
  const map = (sw && sw.switches) || {};
  renderCompliance(sw && sw.compliance);
  const el = document.getElementById('switches');
  if (el) {
    el.innerHTML = Object.entries(S).map(([k, label]) => {
      const on = !!map[k];
      const desc = SWITCH_DESCS[k] || '平台全局功能开关，切换后立即生效';
      return `<div class="sw-row">
        <div class="sw-info">
          <div class="sw-title">${escHtml(label)} <span class="sw-key">${escHtml(k)}</span></div>
          <div class="sw-desc">${escHtml(desc)}</div>
        </div>
        <div class="sw-ctrl">
          <span class="sw-pill ${on ? 'on' : ''}">${on ? '已开启' : '已关闭'}</span>
          <label class="tog"><input type="checkbox" ${on ? 'checked' : ''} data-change="setSwitch" data-args="${escHtml(JSON.stringify([String(k), '$checked']))}"><span class="tog-slider"></span></label>
        </div>
      </div>`;
    }).join('');
  }
  setToggleUi('swWithdraw', 'swWithdrawPill', !!map.withdrawEnabled);
  setToggleUi('swAdReward', 'swAdRewardPill', !!map.adRewardEnabled);
  const setVal = (id, v) => { const node = document.getElementById(id); if (node && v !== undefined && v !== null) node.value = v; };
  if (map.adRewardWithdrawMinFen != null) setVal('swMinWithdrawYuan', (Number(map.adRewardWithdrawMinFen) / 100).toFixed(2));
  if (map.adRewardWithdrawMaxFen != null) setVal('swMaxWithdrawYuan', (Number(map.adRewardWithdrawMaxFen) / 100).toFixed(0));
  if (map.adRewardTPlus1Hours != null) setVal('swTPlus1Hours', Number(map.adRewardTPlus1Hours));
  if (map.adRewardWithdrawMonthlyLimit != null) setVal('swMonthlyLimit', Number(map.adRewardWithdrawMonthlyLimit));
}
async function setSwitch(key, value) {
  const response = await authed('/api/admin/switches', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, value }) });
  if (!response.ok) { const data = await response.json().catch(() => ({})); toast(data.error || '设置失败，请重试', 'err'); loadSwitches(); return; }
  toast(`「${S[key] || key}」已${value ? '开启' : '关闭'}`);
  loadSwitches(); loadOverview();
}
async function setWithdraw(value) {
  await authed('/api/admin/switches', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: 'withdrawEnabled', value }) });
  toast(`提现总开关已${value ? '开启' : '关闭'}`);
  loadSwitches(); loadOverview();
}
async function saveWithdrawParams() {
  const minYuan = Number(document.getElementById('swMinWithdrawYuan').value);
  const maxYuan = Number(document.getElementById('swMaxWithdrawYuan').value);
  const tPlus1 = Number(document.getElementById('swTPlus1Hours').value);
  const monthly = Number(document.getElementById('swMonthlyLimit').value);
  if (!Number.isFinite(minYuan) || minYuan < 0.1) return toast('最低起提不能低于 0.10 元（微信商家转账通道单笔最低）', 'err');
  if (!Number.isFinite(maxYuan) || maxYuan < minYuan || maxYuan >= 2000) return toast('单次上限须大于等于起提且小于 2000 元（避开通道加密收款人姓名要求）', 'err');
  if (!Number.isInteger(tPlus1) || tPlus1 < 0 || tPlus1 > 168) return toast('冷却小时数须为 0~168 的整数', 'err');
  if (!Number.isInteger(monthly) || monthly < 0 || monthly > 31) return toast('每月提现次数须为 0~31 的整数（0 = 不限次数）', 'err');
  const pairs = [
    ['adRewardWithdrawMinFen', Math.round(minYuan * 100)],
    ['adRewardWithdrawMaxFen', Math.round(maxYuan * 100)],
    ['adRewardTPlus1Hours', tPlus1],
    ['adRewardWithdrawMonthlyLimit', monthly],
  ];
  for (const [key, value] of pairs) {
    await authed('/api/admin/switches', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, value }) });
  }
  toast('提现参数已保存并生效');
  const msg = document.getElementById('swParamMsg');
  if (msg) msg.textContent = '已保存：起提 ¥' + minYuan.toFixed(2) + ' · 单次上限 ¥' + maxYuan.toFixed(0) + ' · T+' + tPlus1 + 'h · ' + (monthly === 0 ? '每月不限次数' : '每月 ' + monthly + ' 次');
  loadSwitches();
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
  await post('/api/admin/risk/blacklist', { userId, blocked: true, reason: document.getElementById('blReason').value });
  toast('已拉黑'); loadRisk();
}
async function removeBlacklist() {
  const userId = document.getElementById('blUser').value.trim();
  if (!userId) return toast('请输入用户ID', 'err');
  await post('/api/admin/risk/blacklist', { userId, blocked: false });
  toast('已解封'); loadRisk();
}
async function resolveAppeal(id, accepted) {
  const note = accepted ? '' : prompt('驳回原因（可选）') || '';
  await post('/api/admin/risk/appeals/resolve', { appealId: String(id), accepted, note });
  toast(accepted ? '已受理' : '已驳回'); loadRisk();
}
async function runRiskScan() {
  const r = await post('/api/admin/jobs/risk-scan', {});
  toast(`识别出 ${r.alerts.length} 个预警用户`); loadRisk();
}

