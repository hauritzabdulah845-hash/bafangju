const api = require('../../utils/api');
const { formatTime } = require('../../utils/time');

const STATUS_TEXT = {
  pending_review: '待平台审核',
  approved: '发放中',
  issuing: '发放中',
  done: '已处理，请查看转账明细',
  rejected: '已退回',
};
const TX_TEXT = {
  transferred_pending_confirm: '转账处理中，请查看微信状态',
  confirmed: '已到账',
  expired_refunded: '转账已退回，请查看处理结果',
  submit_failed: '打款失败',
};

Page({
  data: {
    amount: '', withdrawEnabled: false, downNote: '', transferJsapi: null,
    limits: null, requests: [], transfers: [],
    balanceYuan: '0.00',
    receiver: null, // 收款人绑定状态 {bound, name, openidMasked}
  },
  onShow() { this.refresh(); },
  async refresh() {
    const merchantId = getApp().globalData.merchantId;
    if (!merchantId) { wx.reLaunch({ url: '/subpkg-merchant/pages/login/login' }); return; }
    try {
      const [s, rec] = await Promise.all([
        api.get('/api/merchant/withdraw/status', { merchantId }),
        api.get('/api/merchant/withdraw/receiver', {}).catch(() => null),
      ]);
      this.setData({
        withdrawEnabled: s.withdrawEnabled,
        transferJsapi: s.transferJsapi || null,
        downNote: s.withdrawEnabled ? '' : '提现通道维护中，请稍后再试或联系平台运营',
        limits: s.limits ? {
          perTxnYuan: api.fen2yuan(s.limits.perTxnFen),
          dailyYuan: api.fen2yuan(s.limits.dailyFen),
          minYuan: api.fen2yuan(s.limits.minFen),
        } : null,
        requests: s.requests.map((r) => ({ ...r, text: STATUS_TEXT[r.status], yuan: api.fen2yuan(r.fen), remainYuan: api.fen2yuan(r.remainingFen), timeText: formatTime(r.appliedAt) })),
        transfers: s.transfers.map((t) => ({ ...t, text: TX_TEXT[t.status] || t.status, yuan: api.fen2yuan(t.fen), timeText: formatTime(t.issuedAt), openidMasked: t.receiverOpenid ? t.receiverOpenid.slice(0, 6) + '…' : '' })),
        balanceYuan: api.fen2yuan(s.balanceFen),
        receiver: rec ? {
          bound: !!rec.bound,
          name: rec.name || '微信收款',
          openidMasked: rec.openid ? rec.openid.slice(0, 6) + '…' + rec.openid.slice(-4) : '',
        } : null,
      });
    } catch (e) { this.setData({ withdrawEnabled: false, balanceYuan: '暂不可用', requests: [], transfers: [], receiver: null }); wx.showToast({ title: e.message, icon: 'none' }); }
  },
  /** 绑定收款微信：生产用 wx.login code（openid 不经前端）；开发态后端自动降级 */
  async bindReceiver() {
    try {
      const code = await new Promise((resolve, reject) => {
        wx.login({ success: (r) => resolve(r.code), fail: reject });
      });
      const r = await api.post('/api/merchant/withdraw/bind-receiver', { code });
      wx.showToast({ title: r.changed ? '绑定成功' : '已是当前绑定', icon: 'success' });
      this.refresh();
    } catch (e) { wx.showModal({ title: '绑定失败', content: e.message, showCancel: false }); }
  },
  onAmount(e) { this.setData({ amount: e.detail.value }); },
  async apply() {
    const merchantId = getApp().globalData.merchantId;
    const fen = Math.round(parseFloat(this.data.amount || '0') * 100);
    // 不可提现时按钮仍可点击，但必须给出明确原因，避免审核误判「点击无响应」。
    if (!this.data.withdrawEnabled) {
      wx.showModal({ title: '提现通道维护中', content: this.data.downNote || '提现通道维护中，请稍后再试或联系平台运营', showCancel: false });
      return;
    }
    if (!fen) { wx.showToast({ title: '请输入金额', icon: 'none' }); return; }
    // 未绑收款微信先拦截引导（服务端同口径校验兜底）
    if (!this.data.receiver || !this.data.receiver.bound) {
      wx.showModal({ title: '请先绑定收款微信', content: '提现前需先绑定收款微信，钱会转到这个微信的零钱。', showCancel: false });
      return;
    }
    const balanceFen = Math.round(parseFloat(this.data.balanceYuan || '0') * 100);
    if (!balanceFen || fen > balanceFen) {
      wx.showModal({ title: '暂无可申请余额', content: '当前可申请余额不足，请按页面显示的余额输入；订单完成并入账后即可申请。', showCancel: false });
      return;
    }
    try {
      await api.post('/api/merchant/withdraw/apply', { userId: merchantId, fen, idempotencyKey: 'w' + Date.now() });
      wx.showToast({ title: '申请已提交', icon: 'success' });
      this.setData({ amount: '' });
      this.refresh();
    } catch (e) { wx.showModal({ title: '申请失败', content: e.message, showCancel: false }); }
  },
  async confirm(e) {
    const { id, package: packageInfo } = e.currentTarget.dataset;
    const syncConfirm = async () => {
      const r = await api.post('/api/merchant/withdraw/confirm', { transferId: id });
      const ok = r.transfer && r.transfer.status === 'confirmed';
      wx.showToast({ title: ok ? '已确认收款' : '状态已查询，请查看记录', icon: ok ? 'success' : 'none' });
      this.refresh();
    };
    try {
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
          success: () => { syncConfirm().catch((err) => wx.showToast({ title: err.message, icon: 'none' })); },
          fail: () => wx.showToast({ title: '未完成确认，可稍后在转账明细中确认', icon: 'none' }),
        });
      } else {
        await syncConfirm();
      }
    } catch (err) { wx.showToast({ title: err.message, icon: 'none' }); }
  },
});
