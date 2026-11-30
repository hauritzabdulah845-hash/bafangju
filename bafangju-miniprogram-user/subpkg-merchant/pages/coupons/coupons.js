// 我的券（商家端）：发券 + 领取/核销统计（V3.6）
const api = require('../../utils/api');

const TYPES = [
  { key: 'cash', label: '满减券' },
  { key: 'discount', label: '折扣券' },
  { key: 'package', label: '次卡/服务' },
];

Page({
  data: {
    list: [],
    loading: true,
    types: TYPES,
    typeIndex: 0,
    title: '',
    amountYuan: '',
    discount: '',
    minYuan: '',
    totalQty: '',
    totalTimes: '',
    perUserLimit: 1,
    validDays: 30,
    creating: false,
  },
  onShow() {
    const merchantId = getApp().globalData.merchantId;
    if (!merchantId) { wx.reLaunch({ url: '/subpkg-merchant/pages/login/login' }); return; }
    this.load();
  },
  load() {
    const merchantId = getApp().globalData.merchantId;
    api.get('/api/merchant/coupons', { merchantId }).then((list) => {
      this.setData({
        list: (list || []).map((c) => ({
          ...c,
          typeText: c.type === 'discount'
            ? (Number(c.discountRate) * 10).toFixed(1) + ' 折'
            : (c.type === 'package'
              ? ((Number(c.totalTimes) || 1) > 1 ? (c.totalTimes + ' 次卡/服务') : '次卡/服务（单次）')
              : '满 ' + api.fen2yuan(c.minSpendFen) + ' 减 ' + api.fen2yuan(c.amountOffFen)),
          statusText: ({ valid: '发放中', paused: '已停发', pending_review: '待审核', rejected: '已驳回' })[c.status] || c.status,
          statusClass: c.status === 'valid' ? 'green' : (c.status === 'rejected' ? 'danger' : 'gray'),
        })),
        loading: false,
      });
    }).catch(() => this.setData({ loading: false }));
  },
  onType(e) { this.setData({ typeIndex: Number(e.detail.value) }); },
  onInput(e) { this.setData({ [e.currentTarget.dataset.k]: e.detail.value }); },
  create() {
    const d = this.data;
    if (d.creating) return;
    if (!d.title) { wx.showToast({ title: '请填写券名称', icon: 'none' }); return; }
    const body = {
      title: d.title,
      type: TYPES[d.typeIndex].key,
      amountOffFen: Math.round(Number(d.amountYuan || 0) * 100),
      discountRate: Number(d.discount || 0),
      minSpendFen: Math.round(Number(d.minYuan || 0) * 100),
      totalQty: d.totalQty === '' ? null : parseInt(d.totalQty, 10),
      // 次卡可核销次数：不填 = 单次（与旧口径一致）
      totalTimes: d.totalTimes === '' ? undefined : parseInt(d.totalTimes, 10),
      perUserLimit: parseInt(d.perUserLimit, 10) || 1,
      validDays: parseInt(d.validDays, 10) || 30,
    };
    this.setData({ creating: true });
    api.post('/api/merchant/coupons/create', body)
      .then(() => {
        wx.showToast({ title: '已提交审核', icon: 'success' });
        this.setData({ title: '', amountYuan: '', discount: '', minYuan: '', totalQty: '', totalTimes: '' });
        this.load();
      })
      .catch((e) => wx.showToast({ title: e.message, icon: 'none' }))
      .then(() => this.setData({ creating: false }));
  },

  // 暂停/恢复发券（止损）：停发不影响已领券的核销
  toggleStatus(e) {
    const { id, title, status } = e.currentTarget.dataset;
    const toPause = status === 'valid';
    wx.showModal({
      title: toPause ? '暂停发券' : '恢复发券',
      content: toPause
        ? `「${title}」将立即停止发放（用户端不可再领）。已领取的券不受影响，仍可正常核销。`
        : `「${title}」将恢复发放，用户端可继续领取。`,
      confirmText: toPause ? '确认停发' : '确认恢复',
      confirmColor: toPause ? '#B02A30' : '#2E7D32',
      success: (m) => {
        if (!m.confirm) return;
        api.post('/api/merchant/coupons/status', { couponId: id, status: toPause ? 'paused' : 'valid' })
          .then(() => { wx.showToast({ title: toPause ? '已停发' : '已恢复发放', icon: 'success' }); this.load(); })
          .catch((err) => wx.showToast({ title: err.message, icon: 'none' }));
      },
    });
  },
});
