// 商家端 · 入驻资料（PR2）：查看当前资质，提交变更申请（平台审核后生效）
// 名称/联系人/类目/地址坐标/营业执照/门店照片属资质字段；审核期间旧资料继续展示。
// 证照走私有上传（purpose=entry 落私有目录），页面不回显证照原图，只显示是否已提交。
const api = require('../../utils/api');
const app = getApp();

Page({
  data: {
    loading: true,
    error: '',
    saving: false,
    uploading: false,
    profile: null,
    profileChange: null,
    form: { name: '', contact: '', category: '', address: '' },
    lat: null,
    lng: null,
    locText: '',
    licenseUrl: '',   // 本次新上传的营业执照（私有路径）
    shopImgUrl: '',   // 本次新上传的门店照片（私有路径）
    licensePreview: '',
    shopPreview: '',
  },

  onShow() {
    if (!app.globalData.merchantId) {
      wx.reLaunch({ url: '/subpkg-merchant/pages/login/login' });
      return;
    }
    if (this._loaded) return; // 选图/选点返回不重载，保住未提交表单
    this._loaded = true;
    this.load();
  },

  load() {
    this.setData({ loading: true, error: '' });
    return api.get('/api/merchant/profile')
      .then((m) => {
        this.setData({
          loading: false,
          profile: m,
          profileChange: m.profileChange || null,
          form: {
            name: m.name || '', contact: m.contact || '',
            category: m.category || '', address: m.address || '',
          },
          lat: m.lat == null ? null : m.lat,
          lng: m.lng == null ? null : m.lng,
          locText: (m.lat == null || m.lng == null) ? '' : `${Number(m.lat).toFixed(4)} , ${Number(m.lng).toFixed(4)}`,
        });
      })
      .catch((e) => {
        console.error('[entry] 入驻资料加载失败 → ' + String((e && e.message) || '未知错误'));
        this.setData({ loading: false, error: '入驻资料加载失败，请稍后重试' });
      });
  },

  onInput(e) {
    this.setData({ [`form.${e.currentTarget.dataset.key}`]: e.detail.value });
  },

  chooseLocation() {
    wx.chooseLocation({
      success: (res) => {
        this.setData({
          lat: res.latitude, lng: res.longitude,
          locText: `${Number(res.latitude).toFixed(4)} , ${Number(res.longitude).toFixed(4)}`,
          'form.address': res.address || res.name || this.data.form.address,
        });
      },
      fail: (err) => {
        if (err && String(err.errMsg || '').indexOf('cancel') >= 0) return;
        wx.showToast({ title: '请授权位置权限后重试', icon: 'none' });
      },
    });
  },

  // 证照上传：不带 purpose=material 即落私有目录，仅平台后台可查看
  chooseCert(e) {
    if (this.data.uploading) return;
    const kind = e.currentTarget.dataset.kind; // license | shop
    wx.chooseMedia({
      count: 1, mediaType: ['image'], sizeType: ['compressed'],
      success: (res) => {
        const path = res.tempFiles[0].tempFilePath;
        this.setData({ uploading: true, [`${kind}Preview`]: path });
        wx.getFileSystemManager().readFile({
          filePath: path, encoding: 'base64',
          success: (f) => {
            wx.showLoading({ title: '上传中', mask: true });
            api.post('/api/upload', { dataBase64: f.data, ext: path.split('.').pop(), purpose: 'entry' })
              .then((r) => {
                wx.hideLoading();
                this.setData({ uploading: false, [`${kind}Url`]: r.url });
                wx.showToast({ title: '已上传，请提交变更', icon: 'none' });
              })
              .catch((err) => {
                wx.hideLoading();
                this.setData({ uploading: false, [`${kind}Preview`]: '' });
                wx.showToast({ title: err.message, icon: 'none' });
              });
          },
          fail: () => {
            this.setData({ uploading: false, [`${kind}Preview`]: '' });
            wx.showToast({ title: '读取图片失败', icon: 'none' });
          },
        });
      },
    });
  },

  submit() {
    if (this.data.saving) return;
    if (this.data.uploading) return wx.showToast({ title: '图片上传中，请稍候', icon: 'none' });
    const p = this.data.profile || {};
    const f = this.data.form;
    const changes = {};
    if (String(f.name || '').trim() !== (p.name || '')) changes.name = String(f.name || '').trim();
    if (String(f.contact || '').trim() !== (p.contact || '')) changes.contact = String(f.contact || '').trim();
    if (String(f.category || '').trim() !== (p.category || '')) changes.category = String(f.category || '').trim();
    if (String(f.address || '').trim() !== (p.address || '')) changes.address = String(f.address || '').trim();
    if (this.data.lat !== (p.lat == null ? null : p.lat) || this.data.lng !== (p.lng == null ? null : p.lng)) {
      changes.lat = this.data.lat; changes.lng = this.data.lng;
    }
    if (this.data.licenseUrl) changes.licenseImgUrl = this.data.licenseUrl;
    if (this.data.shopImgUrl) changes.shopImgUrl = this.data.shopImgUrl;
    if (!Object.keys(changes).length) return wx.showToast({ title: '资料没有变更', icon: 'none' });

    this.setData({ saving: true });
    api.post('/api/merchant/profile/change', { changes })
      .then((r) => {
        this.setData({ profileChange: r.profileChange, licenseUrl: '', shopImgUrl: '', licensePreview: '', shopPreview: '' });
        wx.showModal({
          title: '变更已提交',
          content: '平台审核通过后新资料生效；审核期间用户端仍展示当前资料。审核结果会在本页显示。',
          showCancel: false,
        });
      })
      .catch((e) => wx.showToast({ title: e.message, icon: 'none' }))
      .finally(() => this.setData({ saving: false }));
  },
});
