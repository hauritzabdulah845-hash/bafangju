'use strict';
const api = require('../../utils/api');
const STATUS_TEXT = { pending_review: '审核中', approved: '审核已通过', rejected: '审核未通过' };
Page({
  data: {
    mode: 'apply', loading: false, querying: false, submitted: false,
    name: '', category: '', contact: '', phone: '', address: '', intro: '',
    password: '', password2: '',
    queryPhone: '', queryPassword: '', result: null,
  },
  onLoad(options) {
    const lastPhone = wx.getStorageSync('localApplyPhone') || '';
    this.setData({
      mode: options && options.mode === 'status' ? 'status' : 'apply',
      phone: lastPhone, queryPhone: lastPhone,
    });
  },
  onInput(e) { this.setData({ [e.currentTarget.dataset.key]: e.detail.value }); },
  switchMode(e) {
    const mode = e.currentTarget.dataset.mode;
    this.setData({ mode, ...(mode === 'status' && this.data.phone ? { queryPhone: this.data.phone } : {}) });
  },
  submit() {
    if (this.data.loading) return;
    const d = this.data;
    const phone = String(d.phone || '').trim();
    if (!String(d.name || '').trim()) return wx.showToast({ title: '请填写门店名称', icon: 'none' });
    if (!String(d.category || '').trim()) return wx.showToast({ title: '请填写经营类别', icon: 'none' });
    if (!String(d.contact || '').trim()) return wx.showToast({ title: '请填写联系人', icon: 'none' });
    if (!/^1[3-9]\d{9}$/.test(phone)) return wx.showToast({ title: '请填写 11 位手机号', icon: 'none' });
    if (!String(d.address || '').trim()) return wx.showToast({ title: '请填写门店地址', icon: 'none' });
    if (!d.password || d.password.length < 10) return wx.showToast({ title: '登录密码至少 10 位', icon: 'none' });
    if (d.password !== d.password2) return wx.showToast({ title: '两次输入的密码不一致', icon: 'none' });
    this.setData({ loading: true });
    api.post('/api/local-merchant/apply', {
      name: d.name.trim(), category: d.category.trim(), contact: d.contact.trim(),
      phone, address: d.address.trim(), intro: d.intro.trim(), password: d.password,
    }).then(() => {
      try { wx.setStorageSync('localApplyPhone', phone); } catch (e) { /* ignore */ }
      this.setData({ submitted: true, queryPhone: phone, queryPassword: d.password });
      wx.showToast({ title: '申请已提交', icon: 'success' });
    }).catch((e) => wx.showModal({ title: '提交失败', content: e.message || '请稍后重试', showCancel: false }))
      .finally(() => this.setData({ loading: false }));
  },
  queryStatus() {
    if (this.data.querying) return;
    const phone = String(this.data.queryPhone || '').trim();
    if (!/^1[3-9]\d{9}$/.test(phone)) return wx.showToast({ title: '请填写 11 位手机号', icon: 'none' });
    if (!this.data.queryPassword) return wx.showToast({ title: '请输入申请时设置的密码', icon: 'none' });
    this.setData({ querying: true, result: null });
    api.post('/api/local-merchant/apply/status', { phone, password: this.data.queryPassword })
      .then((r) => {
        const a = r.application || {};
        this.setData({
          result: {
            ...a,
            statusText: STATUS_TEXT[a.status] || a.status,
            appliedAtText: a.appliedAt ? String(a.appliedAt).replace('T', ' ').slice(0, 16) : '',
          },
        });
      })
      .catch((e) => wx.showToast({ title: e.message || '查询失败', icon: 'none' }))
      .finally(() => this.setData({ querying: false }));
  },
  reapply() {
    this.setData({ mode: 'apply', submitted: false, phone: this.data.queryPhone, result: null });
  },
  goLogin() { wx.redirectTo({ url: '/subpkg-local/pages/login/login' }); },
});
