// 我的客户（商家端）：绑定用户的直推团队列表。
// 数据：GET /api/merchant/customers（服务端复用推广域口径，脱敏展示名与用户端一致）。
// 未绑定用户账号时提示先绑定（绑定入口在本页与「我的」页，凭当前用户会话证明账号归属）。
const api = require('../../utils/api');

Page({
  data: {
    loading: true,
    bound: false,
    boundUser: null,
    members: [],
    binding: false,
  },
  onShow() {
    const merchantId = getApp().globalData.merchantId;
    if (!merchantId) { wx.reLaunch({ url: '/subpkg-merchant/pages/login/login' }); return; }
    this.load();
  },
  load() {
    const merchantId = getApp().globalData.merchantId;
    this.setData({ loading: true });
    api.get('/api/merchant/customers', { merchantId })
      .then((r) => this.setData({
        loading: false,
        bound: !!(r && r.bound),
        boundUser: (r && r.boundUser) || null,
        members: ((r && r.members) || []).map((m, i) => ({
          ...m,
          idx: i + 1,
          joinedAtText: String(m.joinedAt || '').slice(0, 10),
          // 头像分享授权仅面向直接邀请人，商家工作台不展示成员头像，避免私有头像越权/破图
          avatarFull: '',
        })),
      }))
      .catch(() => this.setData({ loading: false }));
  },
  // 客户头像加载失败：回落默认图标
  onAvatarError(e) {
    const idx = e.currentTarget.dataset.idx;
    if (idx == null) return;
    this.setData({ [`members[${idx}].avatarFull`]: '' });
  },
  bindUser() {
    if (this.data.binding) return;
    const userToken = wx.getStorageSync('userToken') || '';
    if (!userToken) {
      wx.showToast({ title: '请先在小程序用户端登录', icon: 'none' });
      return;
    }
    wx.showModal({
      title: '绑定用户账号',
      content: '将把你当前登录的用户账号绑定到本商家。绑定后，你介绍的用户会进入你的推广团队并显示在这里。绑定后不可更换，确认绑定吗？',
      success: (r) => {
        if (!r.confirm) return;
        this.setData({ binding: true });
        api.post('/api/merchant/bind-user', { userToken })
          .then(() => {
            wx.showToast({ title: '绑定成功', icon: 'success' });
            this.load();
          })
          .catch((e) => wx.showToast({ title: (e && e.message) || '绑定失败，请重试', icon: 'none' }))
          .finally(() => this.setData({ binding: false }));
      },
    });
  },
});
