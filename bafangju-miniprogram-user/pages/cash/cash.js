// 我的奖励（V4.0）：余额 / 实名认证 / 提现申请 / 明细流水
// 合规文案口径：只说「奖励 / 提现申请」，不出现「赚钱 / 收益 / 日结」
const api = require('../../utils/api');
const time = require('../../utils/time');

Page({
  data: {
    cash: null,
    withdrawals: [],
    transferJsapi: null,
    // 实名表单
    showRealname: false,
    rnName: '',
    rnId: '',
    rnSubmitting: false,
    withdrawing: false,
  },

  onShow() {
    this.load();
  },

  load() {
    Promise.all([
      api.get('/api/user/cash'),
      api.get('/api/user/reward-withdrawals'),
    ])
      .then(([cash, wd]) => {
        this.setData({
          // 已实名时展示本人姓名/脱敏证件号与实名时间（服务端仅对本人下发）
          cash: { ...cash, realnameAtText: cash.realnameAt ? time.formatTime(cash.realnameAt) : '' },
          withdrawals: wd.withdrawals || [],
          transferJsapi: wd.transferJsapi || null,
          showRealname: !cash.realnamed,
        });
      })
      .catch((e) => wx.showToast({ title: e.message || '加载失败', icon: 'none' }));
  },

  onNameInput(e) { this.setData({ rnName: e.detail.value }); },
  onIdInput(e) { this.setData({ rnId: e.detail.value }); },

  submitRealname() {
    if (this.data.rnSubmitting) return;
    const name = this.data.rnName.trim();
    const idCard = this.data.rnId.trim().toUpperCase();
    if (name.length < 2) return wx.showToast({ title: '请输入真实姓名', icon: 'none' });
    if (!/^\d{17}[\dX]$/.test(idCard)) return wx.showToast({ title: '身份证号格式不正确', icon: 'none' });
    // 年龄预检（中-18）：按身份证出生日期推算，未满 18 周岁直接拒绝（服务端同规则兜底）
    const birth = idCard.slice(6, 14);
    const by = Number(birth.slice(0, 4)); const bm = Number(birth.slice(4, 6)); const bd = Number(birth.slice(6, 8));
    const now = new Date();
    let age = now.getFullYear() - by;
    if (now.getMonth() + 1 < bm || (now.getMonth() + 1 === bm && now.getDate() < bd)) age -= 1;
    if (!(age >= 18)) return wx.showToast({ title: '未满 18 周岁不得参与提现/推广', icon: 'none' });
    // 敏感个人信息单独同意（致命-7）：身份证号属敏感个人信息，提交前单独弹窗，
    // 用户显式同意后才发送；不同意则不提交、不影响浏览等其他功能。
    wx.showModal({
      title: '身份资料单独同意',
      content: '你即将提交姓名与身份证号（敏感个人信息），用于身份资料格式校验、提现处理及适用的税务处理；目前未核验姓名与证件是否真实对应。我们仅保存身份证号的加盐摘要与脱敏展示，不保存完整证号原文；账号注销后将匿名化处理。点击「同意并提交」表示你单独同意我们处理上述信息。',
      confirmText: '同意并提交',
      cancelText: '不同意',
      success: (r) => {
        if (!r.confirm) return;
        this.setData({ rnSubmitting: true });
        api.post('/api/user/realname', { name, idCard })
          .then(() => {
            wx.showToast({ title: '资料已提交', icon: 'success' });
            this.setData({ rnSubmitting: false, showRealname: false });
            this.load();
          })
          .catch((e) => {
            this.setData({ rnSubmitting: false });
            wx.showToast({ title: e.message || '资料提交失败', icon: 'none' });
          });
      },
    });
  },

  // 确认收款：拉起微信官方确认页（24 小时内确认），成功后同步服务端状态
  confirmWithdraw(e) {
    const { id, package: packageInfo } = e.currentTarget.dataset;
    const syncConfirm = () => api.post('/api/user/reward-withdraw/confirm', { withdrawalId: id })
      .then((r) => { wx.showToast({ title: r.status === 'paid' ? '已确认收款' : '状态已查询，请查看记录', icon: r.status === 'paid' ? 'success' : 'none' }); this.load(); })
      .catch((err) => wx.showToast({ title: err.message, icon: 'none' }));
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
        fail: () => wx.showToast({ title: '未完成确认，可稍后在提现记录中确认', icon: 'none' }),
      });
    } else {
      syncConfirm();
    }
  },

  applyWithdraw() {
    if (this.data.withdrawing || !this.data.cash) return;
    const c = this.data.cash;
    if (!c.canWithdraw) {
      return wx.showToast({ title: '暂无可提现余额', icon: 'none' });
    }
    if (c.monthlyLeft != null && c.monthlyLeft <= 0) return wx.showToast({ title: '本月提现次数已用完', icon: 'none' });
    wx.showModal({
      title: '确认提现',
      content: `本次申请提现 ¥${(c.withdrawableFen / 100).toFixed(2)} 至本人微信零钱，确认收款后到账零钱。确认提交？`,
      success: (r) => {
        if (!r.confirm) return;
        this.setData({ withdrawing: true });
        api.post('/api/user/reward-withdraw', { idempotencyKey: 'rw' + Date.now() })
          .then((r) => {
            // 按服务端实际状态提示（拒审根因修复：不再无条件弹成功）
            if (r.status === 'failed') {
              wx.showToast({ title: '打款失败，金额已退回余额', icon: 'none' });
            } else if (r.status === 'pending_confirm') {
              wx.showToast({ title: '处理中，请查看提现记录', icon: 'none' });
            } else {
              wx.showToast({ title: '提现已提交', icon: 'success' });
            }
            this.setData({ withdrawing: false });
            this.load();
          })
          .catch((e) => {
            this.setData({ withdrawing: false });
            wx.showToast({ title: e.message || '申请失败', icon: 'none' });
          });
      },
    });
  },
});
