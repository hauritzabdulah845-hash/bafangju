'use strict';
const api = require('../../utils/api');
Page({
  data: { username: '', password: '', loading: false },
  onInput(e) { this.setData({ [e.currentTarget.dataset.key]: e.detail.value }); },
  goApply() { wx.navigateTo({ url: '/subpkg-local/pages/apply/apply' }); },
  goApplyStatus() { wx.navigateTo({ url: '/subpkg-local/pages/apply/apply?mode=status' }); },
  onShow() {
    if (wx.getStorageSync('localMerchantToken')) wx.redirectTo({ url: '/subpkg-local/pages/profile/profile' });
  },
  login() {
    if (this.data.loading) return;
    if (!String(this.data.username || '').trim() || !this.data.password) return wx.showToast({ title: '请输入账号和密码', icon: 'none' });
    this.setData({ loading: true });
    api.post('/api/local-merchant/login', { username: this.data.username.trim(), password: this.data.password })
      .then((result) => {
        wx.setStorageSync('localMerchantToken', result.token);
        wx.setStorageSync('localMerchantId', result.merchant.id);
        wx.setStorageSync('localMerchantName', result.merchant.name);
        wx.redirectTo({ url: '/subpkg-local/pages/profile/profile' });
      })
      .catch((e) => wx.showToast({ title: e.message || '登录失败', icon: 'none' }))
      .finally(() => this.setData({ loading: false }));
  },
});
