'use strict';

const api = require('../../utils/api');
const { BASE_URL } = require('../../config');

Page({
  data: {
    items: [], visible: [], keyword: '', loading: true, error: false, baseUrl: BASE_URL,
    credentialVisible: false, credentialLoading: false, credential: null, credentialMerchant: '', credentialOffer: '',
  },

  onShow() { this.load(); },

  onPullDownRefresh() {
    this.load().finally(() => wx.stopPullDownRefresh());
  },

  load() {
    this.setData({ loading: true, error: false });
    return api.get('/api/partners')
      .then((data) => {
        const items = (data.items || []).map((item) => ({
          ...item,
          cover: item.coverUrl ? BASE_URL + item.coverUrl : '',
          discountPercent: Number(item.discountPercent) || 0,
          offerText: [Number(item.discountPercent) > 0 ? `到店优惠 ${Number(item.discountPercent)}%` : '', item.memberOffer]
            .filter(Boolean).join('；'),
          metaText: [item.businessHours, item.address].filter(Boolean).join(' · '),
        }));
        this.setData({ items, loading: false }, () => this.filter());
      })
      .catch(() => this.setData({ items: [], visible: [], loading: false, error: true }));
  },

  onKeywordInput(e) {
    this.setData({ keyword: String(e.detail.value || '') }, () => this.filter());
  },

  clearKeyword() {
    this.setData({ keyword: '' }, () => this.filter());
  },

  filter() {
    const keyword = String(this.data.keyword || '').trim().toLowerCase();
    const visible = !keyword ? this.data.items : this.data.items.filter((item) =>
      `${item.name} ${item.category} ${item.address} ${item.memberOffer} ${item.offerText}`.toLowerCase().includes(keyword));
    this.setData({ visible });
  },

  showMemberPass(e) {
    const merchantName = String(e.currentTarget.dataset.name || '').trim();
    const offer = String(e.currentTarget.dataset.offer || '').trim();
    this.setData({ credentialLoading: true, credentialMerchant: merchantName, credentialOffer: offer });
    return api.get('/api/partners/member-pass')
      .then((credential) => this.setData({ credential, credentialVisible: true, credentialLoading: false }))
      .catch((err) => {
        this.setData({ credentialLoading: false });
        const message = err && err.message ? err.message : '';
        const needsLogin = /登录|隐私政策/.test(message);
        wx.showModal({
          title: needsLogin ? '需要登录' : '会员凭证暂不可用',
          content: message || (needsLogin ? '请先登录八方聚，再向商家出示会员凭证。' : '网络繁忙，请稍后重试。'),
          showCancel: false,
        });
      });
  },

  closeMemberPass() {
    this.setData({ credentialVisible: false });
  },

  noop() {},

  callMerchant(e) {
    const phone = String(e.currentTarget.dataset.phone || '').trim();
    if (!phone) return wx.showToast({ title: '商家暂未公开联系电话', icon: 'none' });
    wx.makePhoneCall({ phoneNumber: phone });
  },
});
