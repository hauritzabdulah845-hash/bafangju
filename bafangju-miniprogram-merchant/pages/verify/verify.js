// 到店核销（商家端）：券码 → 券面/可用性 → 券前消费总额 → 优惠与顾客应付 → 核销计服务费（V4.4）
const api = require('../../utils/api');

Page({
  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) this.getTabBar().setData({ selected: 1 });
    try { const pending = wx.getStorageSync(this.pendingKey()); this.setData({ pending: pending || null }); } catch (_) { this.setData({ pending: { corrupt: true } }); wx.showToast({ title: '无法读取核销状态', icon: 'none' }); }
  },
  data: {
    code: '', amount: '', pending: null,
    coupon: null,      // 券面信息（查券成功后展示）
    usable: false,
    preview: null,     // { discountYuan, payableYuan, belowMin, minYuan, totalYuan }
    noCoupon: false,
    result: null,
    submitting: false,
    looking: false,
  },

  pendingKey() { return 'bfj_redeem_pending_' + String(getApp().globalData.merchantId || ''); },
  onCode(e) {
    if (this.data.pending) return;
    const code = String(e.detail.value || '').trim();
    this.setData({ code, coupon: null, usable: false, preview: null, noCoupon: false });
    if (code.length === 8) this.lookup();
  },

  /** 查券（无副作用）：确认是本店券且未使用，展示券面 */
  lookup() {
    const code = this.data.code;
    if (!code || this.data.looking) return;
    this.setData({ looking: true });
    api.get('/api/merchant/coupons/lookup', { code })
      .then((r) => {
        const c = r.coupon || {};
        const valueText = c.type === 'discount'
          ? String(Number((Number(c.discountRate) * 10).toFixed(1))) + ' 折'
          : (c.type === 'package'
            ? ((Number(r.totalTimes) || 1) > 1 ? (r.totalTimes + ' 次卡') : '次卡/服务')
            : '¥' + api.fen2yuan(c.amountOffFen || 0));
        // 次卡（V4.6）：展示剩余次数；核销后券不会作废，可继续核销直到次数用完
        const isTimes = c.type === 'package' && (Number(r.totalTimes) || 1) > 1;
        this.setData({
          coupon: {
            ...c,
            valueText,
            minText: c.minSpendFen ? '满 ' + api.fen2yuan(c.minSpendFen) + ' 元可用' : '无门槛',
            timesText: isTimes ? ('已用 ' + (r.usedTimes || 0) + '/' + r.totalTimes + ' 次，剩 ' + r.remainingTimes + ' 次') : '',
            statusText: r.status === 'used'
              ? (isTimes ? '次数已用完' : '该券已核销')
              : (r.status === 'expired' ? '该券已过期' : (isTimes ? '待核销（剩 ' + r.remainingTimes + ' 次）' : '待核销')),
            expireText: r.expiresAt ? String(r.expiresAt).slice(0, 10) : '',
          },
          usable: !!r.usable,
          preview: null,
          noCoupon: false,
        });
        if (!r.usable) {
          wx.showToast({ title: r.status === 'used' ? (isTimes ? '该次卡次数已用完' : '该券已核销') : '该券已过期', icon: 'none' });
        } else {
          this.computePreview();
        }
      })
      .catch((e) => {
        this.setData({ coupon: null, usable: false, preview: null, noCoupon: true });
        wx.showToast({ title: e.message || '查券失败', icon: 'none' });
      })
      .then(() => this.setData({ looking: false }));
  },

  /** 输入消费总额时实时算优惠与顾客应付（口径：券前总额，与后端同公式） */
  onAmount(e) {
    if (this.data.pending) return;
    this.setData({ amount: e.detail.value }, () => this.computePreview());
  },

  computePreview() {
    const { coupon, amount } = this.data;
    if (!coupon) { this.setData({ preview: null }); return; }
    const yuan = Number(amount);
    if (!yuan || yuan <= 0) { this.setData({ preview: null }); return; }
    const totalFen = Math.round(yuan * 100);
    let discountFen = 0;
    let payableFen = totalFen;
    if (coupon.type === 'discount') {
      const rate = Number(coupon.discountRate);
      payableFen = Math.round(totalFen * rate);
      discountFen = totalFen - payableFen;
    } else if (coupon.type !== 'package') {
      discountFen = Math.min(totalFen, Number(coupon.amountOffFen) || 0);
      payableFen = totalFen - discountFen;
    }
    const minFen = Number(coupon.minSpendFen) || 0;
    this.setData({
      preview: {
        totalYuan: api.fen2yuan(totalFen),
        discountYuan: api.fen2yuan(discountFen),
        payableYuan: api.fen2yuan(payableFen),
        belowMin: totalFen < minFen,
        minYuan: api.fen2yuan(minFen),
      },
    });
  },

  scan() {
    if (this.data.pending) return;
    wx.scanCode({
      success: (res) => {
        const code = String(res.result || '').trim().slice(0, 8);
        this.setData({ code, coupon: null, usable: false, preview: null, noCoupon: false }, () => this.lookup());
      },
    });
  },

  clearPending() {
    try { wx.removeStorageSync(this.pendingKey()); this.setData({ pending: null }); return true; }
    catch (_) { wx.showToast({ title: '无法清除本地状态，请重试', icon: 'none' }); return false; }
  },
  showRedeemResult(r) {
    if (!this.clearPending()) return;
    const hasLeft = (Number(r.remainingTimes) || 0) > 0;
    this.setData({ result: { ok: true, amountYuan: api.fen2yuan(r.alliance.amountFen),
      discountYuan: api.fen2yuan(r.discountFen || 0), payableYuan: api.fen2yuan(r.payableFen || 0),
      couponFee: api.fen2yuan(r.couponFeeFen), verifyFee: api.fen2yuan(r.verifyFeeFen), totalFee: api.fen2yuan(r.grossFeeFen),
      timesText: (Number(r.totalTimes) || 1) > 1 ? ('本次是第 ' + (r.claim.usedTimes || 0) + '/' + r.totalTimes + ' 次，剩余 ' + r.remainingTimes + ' 次') : '' },
      amount: '', ...(hasLeft ? {} : { code: '', coupon: null, usable: false, preview: null, noCoupon: false }) });
    wx.showToast({ title: '核销成功', icon: 'success' });
    if (hasLeft && this.data.code) this.lookup();
  },
  doVerify() {
    if (this.data.submitting) return;
    let pending = this.data.pending;
    if (pending && (!pending.requestId || !pending.code || !pending.amountFen)) { wx.showToast({ title: '本地记录异常，请联系平台', icon: 'none' }); return; }
    if (!pending) {
      const { code, amount, coupon, usable, preview } = this.data;
      const yuan = Number(amount);
      if (!code || !yuan || yuan <= 0 || !coupon || !usable || (preview && preview.belowMin)) {
        wx.showToast({ title: '请确认券码、可用状态及消费金额', icon: 'none' }); return;
      }
      pending = { code, amountFen: Math.round(yuan * 100), requestId: 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2) };
      try { wx.setStorageSync(this.pendingKey(), pending); } catch (_) { wx.showToast({ title: '无法保存核销请求，请勿继续', icon: 'none' }); return; }
      this.setData({ pending });
    }
    this.setData({ submitting: true });
    api.post('/api/merchant/coupons/redeem', pending)
      .then((r) => this.showRedeemResult(r))
      .catch(() => this.setData({ result: { ok: false, msg: '结果未确认，请重试原请求或核查后取消，勿重新发起。' } }))
      .then(() => this.setData({ submitting: false }));
  },
  cancelPending() {
    const pending = this.data.pending;
    if (!pending || !pending.requestId || this.data.submitting) return;
    wx.showModal({ title: '核查并结束请求', content: '系统会先查询并封存此请求；若已核销则显示原结果，未核销则取消。', success: (m) => {
      if (!m.confirm) return;
      this.setData({ submitting: true });
      api.post('/api/merchant/coupons/redeem-cancel', { requestId: pending.requestId })
        .then((r) => { if (r.state === 'completed') this.showRedeemResult(r.result); else if (r.state === 'cancelled' && this.clearPending()) this.setData({ result: { ok: false, msg: '原请求已取消，未扣次。' } }); })
        .catch(() => wx.showToast({ title: '核查失败，请保持请求并重试', icon: 'none' }))
        .then(() => this.setData({ submitting: false }));
    } });
  },
});
