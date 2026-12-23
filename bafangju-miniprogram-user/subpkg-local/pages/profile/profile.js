'use strict';
const api = require('../../utils/api');
const { BASE_URL } = require('../../../config');
Page({
  data: { loading: true, saving: false, uploading: false, error: '', id: '', name: '', category: '',
    phone: '', businessHours: '', address: '', intro: '', memberOffer: '', discountPercent: '', coverUrl: '', coverPreview: '', gallery: [] },
  onShow() {
    if (!wx.getStorageSync('localMerchantToken')) {
      wx.redirectTo({ url: '/subpkg-local/pages/login/login' });
      return;
    }
    this.load();
  },
  load() {
    this.setData({ loading: true, error: '' });
    return api.get('/api/local-merchant/profile').then((p) => this.setData({
      id: p.id, name: p.name, category: p.category || '', phone: p.phone || '',
      businessHours: p.businessHours || '', address: p.address || '', intro: p.intro || '',
      memberOffer: p.memberOffer || '', discountPercent: p.discountPercent ? String(p.discountPercent) : '', coverUrl: p.coverUrl || '',
      coverPreview: p.coverUrl ? BASE_URL + p.coverUrl : '',
      gallery: (p.galleryUrls || []).map((url) => ({ url, preview: BASE_URL + url })), loading: false,
    })).catch((e) => {
      this.setData({ loading: false, error: e.statusCode === 401 ? '登录已过期，请重新登录' : e.message });
      if (e.statusCode === 401) wx.redirectTo({ url: '/subpkg-local/pages/login/login' });
    });
  },
  onInput(e) { this.setData({ [e.currentTarget.dataset.key]: e.detail.value }); },
  chooseCover() {
    if (this.data.uploading) return;
    wx.chooseMedia({ count: 1, mediaType: ['image'], sizeType: ['compressed'], success: (res) => {
      const path = res.tempFiles[0].tempFilePath;
      this.setData({ uploading: true }); wx.showLoading({ title: '上传中', mask: true });
      api.uploadImage(path).then((r) => {
        if (r.securityStatus === 'review') throw new Error(r.warning || '图片待审核通过后才能使用');
        this.setData({ coverUrl: r.url, coverPreview: path });
        wx.showToast({ title: '店招照片已上传，请保存', icon: 'none' });
      }).catch((e) => wx.showToast({ title: e.message || '上传失败', icon: 'none' }))
        .finally(() => { wx.hideLoading(); this.setData({ uploading: false }); });
    } });
  },
  chooseGallery() {
    if (this.data.uploading) return;
    const remain = 9 - this.data.gallery.length;
    if (remain < 1) return wx.showToast({ title: '相册最多 9 张', icon: 'none' });
    wx.chooseMedia({ count: remain, mediaType: ['image'], sizeType: ['compressed'], success: (res) => {
      this.setData({ uploading: true }); wx.showLoading({ title: '上传中', mask: true });
      Promise.all(res.tempFiles.map((file) => api.uploadImage(file.tempFilePath).then((r) => {
        if (r.securityStatus === 'review') throw new Error(r.warning || '图片待审核通过后才能使用');
        return { url: r.url, preview: file.tempFilePath };
      }))).then((items) => {
        this.setData({ gallery: this.data.gallery.concat(items).slice(0, 9) });
        wx.showToast({ title: '照片已上传，请保存', icon: 'none' });
      }).catch((e) => wx.showToast({ title: e.message || '上传失败', icon: 'none' }))
        .finally(() => { wx.hideLoading(); this.setData({ uploading: false }); });
    } });
  },
  removeGallery(e) {
    const gallery = this.data.gallery.slice();
    gallery.splice(Number(e.currentTarget.dataset.index), 1);
    this.setData({ gallery });
  },
  save() {
    if (this.data.saving || this.data.uploading) return;
    this.setData({ saving: true });
    api.post('/api/local-merchant/profile', {
      coverUrl: this.data.coverUrl, galleryUrls: this.data.gallery.map((x) => x.url),
      phone: this.data.phone.trim(), businessHours: this.data.businessHours.trim(),
      address: this.data.address.trim(), intro: this.data.intro.trim(),
      discountPercent: this.data.discountPercent.trim(),
    }).then(() => wx.showToast({ title: '门店资料已保存', icon: 'success' }))
      .catch((e) => wx.showToast({ title: e.message || '保存失败', icon: 'none' }))
      .finally(() => this.setData({ saving: false }));
  },
  logout() {
    api.post('/api/local-merchant/logout', {}).catch(() => {}).finally(() => {
      wx.removeStorageSync('localMerchantToken'); wx.removeStorageSync('localMerchantId'); wx.removeStorageSync('localMerchantName');
      wx.redirectTo({ url: '/subpkg-local/pages/login/login' });
    });
  },
});
