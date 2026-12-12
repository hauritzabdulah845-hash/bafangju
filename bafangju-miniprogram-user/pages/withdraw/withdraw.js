// 用户提现（收益账户）。合规：仅分佣收益可提现；排队/季度分红默认进消费余额不可提现；
// 开关 withdrawEnabled 控制（待确认事项 19）；收款微信已在登录时服务端自动绑定。
const api = require('../../utils/api');
const { formatTime } = require('../../utils/time');
const content = require('../../utils/content');
const app = getApp();

Page({
  data: {
    balanceYuan: '0.00', amount: '', withdrawEnabled: false, downNote: '', transferJsapi: null,
    limits: null, requests: [], transfers: [], receiver: null,
    ct: {},
  },
  onShow() {
    if (!app.globalData.userId) { setTimeout(() => this.onShow(), 600); return; }
    this.refresh();
    content.ready().then(() => this.applyContent());
  },
  // 后台配置了就用后台文案，未配置保留内置文案（downNote）
  applyContent() {
    this.setData({ ct: content.pick(['withdraw.closed']) });
  },
  refresh() {
    const userId = app.globalData.userId;
    this.setData({ limits: null });
    api.get('/api/user/withdraw/status?userId=' + userId).then((s) => this.setData({
      withdrawEnabled: s.withdrawEnabled,
      transferJsapi: s.transferJsapi || null,
      downNote: s.withdrawEnabled ? '' : '提现通道维护中，请稍后再试',
      limits: s.limits ? { perTxn: api.fen2yuan(s.limits.perTxnFen), daily: api.fen2yuan(s.limits.dailyFen), min: api.fen2yuan(s.limits.minFen) } : null,
      requests: s.requests.map((r) => ({ ...r, yuan: api.fen2yuan(r.fen), remain: api.fen2yuan(r.remainingFen), timeText: formatTime(r.appliedAt) })),
      transfers: s.transfers.map((t) => ({ ...t, yuan: api.fen2yuan(t.fen), timeText: formatTime(t.issuedAt) })),
      balanceYuan: api.fen2yuan(s.balanceFen),
      receiver: s.receiver || null,
    })).catch((e) => { this.setData({ withdrawEnabled: false, balanceYuan: '暂不可用', requests: [], transfers: [], receiver: null }); wx.showToast({ title: e.message, icon: 'none' }); });
  },
  inputAmount(e) { this.setData({ amount: e.detail.value }); },
  apply() {
    const yuan = parseFloat(this.data.amount);
    // 不可提现时按钮仍可点击，但必须给出明确原因，避免审核误判「点击无响应」。
    if (!this.data.withdrawEnabled) {
      wx.showModal({ title: '提现通道维护中', content: this.data.downNote || '提现通道维护中，请稍后再试', showCancel: false });
      return;
    }
    if (!yuan || yuan <= 0) { wx.showToast({ title: '请输入金额', icon: 'none' }); return; }
    if (this.data.receiver && !this.data.receiver.bound) {
      wx.showModal({ title: '请先绑定收款微信', content: '请退出重新登录，系统会自动绑定收款微信后再提现。', showCancel: false });
      return;
    }
    const balanceFen = Math.round(parseFloat(this.data.balanceYuan || '0') * 100);
    if (!balanceFen || Math.round(yuan * 100) > balanceFen) {
      wx.showModal({ title: '暂无可提现余额', content: '当前可提现余额不足，请按页面显示的余额输入；收益结算后即可申请。', showCancel: false });
      return;
    }
    api.post('/api/user/withdraw/apply', {
      userId: app.globalData.userId,
      fen: Math.round(yuan * 100),
      idempotencyKey: 'u' + app.globalData.userId + '-' + Date.now(),
    }).then(() => {
      wx.showToast({ title: '提现已发起', icon: 'success' });
      this.setData({ amount: '' });
      this.refresh();
    }).catch((e) => wx.showToast({ title: e.message, icon: 'none' }));
  },
  confirm(e) {
    const { id, package: packageInfo } = e.currentTarget.dataset;
    const syncConfirm = () => api.post('/api/user/withdraw/confirm', { userId: app.globalData.userId, transferId: id })
      .then((r) => { const ok = r.transfer && r.transfer.status === 'confirmed'; wx.showToast({ title: ok ? '已确认收款' : '状态已查询，请查看记录', icon: ok ? 'success' : 'none' }); this.refresh(); })
      .catch((err) => wx.showToast({ title: err.message, icon: 'none' }));
    // 真实通道：拉起微信官方确认收款页（24 小时内确认）；无 package_info（开发/mock）时直接同步记账
    // wx.requestMerchantTransfer 必须传 {mchId, appId, package}；只传 packageInfo 会报「商户号错误」
    if (packageInfo && wx.requestMerchantTransfer) {
      const jsapi = this.data.transferJsapi;
      if (!jsapi || !jsapi.mchId || !jsapi.appId) {
        wx.showToast({ title: '确认参数缺失，请稍后重试', icon: 'none' });
        return;
      }
      wx.requestMerchantTransfer({
        mchId: jsapi.mchId,
        appId: jsapi.appId,
        package: packageInfo,
        success: () => syncConfirm(),
        fail: () => wx.showToast({ title: '未完成确认，可稍后在转账明细中确认', icon: 'none' }),
      });
    } else {
      syncConfirm();
    }
  },
});
