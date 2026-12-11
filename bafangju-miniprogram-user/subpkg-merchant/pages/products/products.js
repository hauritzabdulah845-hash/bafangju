// 我的商品（商家端）：上传商品 → 平台审核 → 上架售卖（V3.23）
// 要点：类目只能选平台已有类目（让利比例由平台定）；提交/修改后平台审核通过才上架；
// 驳回会写明原因，修改后可重新提交审核。
const api = require('../../utils/api');
const { productYuanToFen } = require('../../utils/money');

Page({
  data: {
    list: [],
    categories: [],
    catIndex: 0,
    loading: true,
    // 表单
    editingId: '', // 空 = 新增；有值 = 修改该商品
    name: '',
    priceYuan: '',
    costYuan: '',
    deliveryTypes: [
      { key: 'express', label: '快递到家' },
      { key: 'store', label: '到店自提/核销' },
    ],
    deliveryIndex: 0,
    imageUrl: '',
    imageFull: '',
    detailImages: [],
    sellingPoint: '',
    description: '',
    // 预约型商品字段：库存（空=不限）、核销有效期天数（空=长期有效）、下单须选服务日期
    stock: '',
    verifyValidDays: '',
    requireServiceDate: false,
    ladderEnabled: true, // 参加复购阶梯优惠（默认参加；关闭后恒按售价全价）
    uploading: false,
    uploadingDetail: false,
    submitting: false,
  },
  onShow() {
    const merchantId = getApp().globalData.merchantId;
    if (!merchantId) { wx.reLaunch({ url: '/subpkg-merchant/pages/login/login' }); return; }
    this.load();
  },
  load() {
    Promise.all([
      api.get('/api/merchant/categories'),
      api.get('/api/merchant/products'),
    ]).then(([cats, list]) => {
      this.setData({
        categories: cats || [],
        list: (list || []).map((p) => ({
          ...p,
          // 商品图是站内相对路径（/uploads/xxx），小程序 image 必须用完整地址才能显示
          imageFull: p.imageUrl ? api.BASE_URL + p.imageUrl : '',
          statusClass: p.status === 'on_sale' ? 'green'
            : p.status === 'pending_review' ? 'accent'
            : p.status === 'rejected' ? 'danger' : 'gray',
          deliveryText: p.deliveryType === 'store' ? '到店自提/核销' : '快递到家',
          // 预约字段摘要（列表小字；stock==null 表示不限库存不显示）
          stockText: p.stock == null ? '' : '库存 ' + p.stock,
          verifyText: p.verifyValidDays ? '凭码 ' + p.verifyValidDays + ' 天有效' : '',
          requireDateText: p.requireServiceDate ? '需选服务日期' : '',
          ladderText: p.ladderEnabled === false ? '不参加复购优惠' : '',
        })),
        loading: false,
      });
    }).catch(() => this.setData({ loading: false }));
  },
  onCat(e) { this.setData({ catIndex: Number(e.detail.value) }); },
  onDelivery(e) { this.setData({ deliveryIndex: Number(e.detail.value) }); },
  onInput(e) { this.setData({ [e.currentTarget.dataset.k]: e.detail.value }); },
  chooseImage() {
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      success: (res) => {
        const filePath = res.tempFiles[0].tempFilePath;
        const ext = (String(filePath).split('.').pop() || 'jpg').toLowerCase();
        wx.getFileSystemManager().readFile({
          filePath,
          encoding: 'base64',
          success: (r) => {
            this.setData({ uploading: true });
            api.post('/api/upload', { dataBase64: r.data, ext, purpose: 'material' })
              .then((u) => this.setData({ imageUrl: u.url, imageFull: api.BASE_URL + u.url }))
              .catch((err) => wx.showToast({ title: err.message, icon: 'none' }))
              .then(() => this.setData({ uploading: false }));
          },
          fail: () => wx.showToast({ title: '读取图片失败', icon: 'none' }),
        });
      },
    });
  },
  clearImage() { this.setData({ imageUrl: '', imageFull: '' }); },
  chooseDetailImages() {
    const remain = 10 - this.data.detailImages.length;
    if (remain <= 0) return;
    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      success: (res) => {
        const files = res.tempFiles || [];
        if (!files.length) return;
        this.setData({ uploadingDetail: true });
        const fsm = wx.getFileSystemManager();
        const uploadOne = (filePath) => new Promise((resolve, reject) => {
          const ext = (String(filePath).split('.').pop() || 'jpg').toLowerCase();
          fsm.readFile({
            filePath,
            encoding: 'base64',
            success: (r) => {
              api.post('/api/upload', { dataBase64: r.data, ext, purpose: 'material' })
                .then((u) => resolve({ url: u.url, full: api.BASE_URL + u.url }))
                .catch(reject);
            },
            fail: () => reject(new Error('读取图片失败')),
          });
        });
        Promise.all(files.map((f) => uploadOne(f.tempFilePath)))
          .then((added) => {
            const next = [...this.data.detailImages, ...added].slice(0, 10);
            this.setData({ detailImages: next });
          })
          .catch((err) => wx.showToast({ title: err.message || '上传失败', icon: 'none' }))
          .then(() => this.setData({ uploadingDetail: false }));
      },
    });
  },
  removeDetailImage(e) {
    const idx = Number(e.currentTarget.dataset.idx);
    const next = this.data.detailImages.filter((_, i) => i !== idx);
    this.setData({ detailImages: next });
  },
  previewDetailImage(e) {
    const current = e.currentTarget.dataset.url;
    const urls = this.data.detailImages.map((x) => x.full);
    if (current && urls.length) wx.previewImage({ current, urls });
  },
  // 点列表里的「修改」：把商品数据回填到表单
  edit(e) {
    const p = this.data.list.find((x) => x.id === e.currentTarget.dataset.id);
    if (!p) return;
    const catIndex = Math.max(0, this.data.categories.findIndex((c) => c.id === p.categoryId));
    this.setData({
      editingId: p.id,
      name: p.name,
      priceYuan: api.fen2yuan(p.priceFen),
      costYuan: api.fen2yuan(p.costFen),
      catIndex,
      deliveryIndex: p.deliveryType === 'store' ? 1 : 0,
      imageUrl: p.imageUrl || '',
      imageFull: p.imageUrl ? api.BASE_URL + p.imageUrl : '',
      detailImages: (Array.isArray(p.detailImages) ? p.detailImages : []).map((url) => ({ url, full: api.BASE_URL + url })),
      sellingPoint: p.sellingPoint || '',
      description: p.description || '',
      stock: p.stock == null ? '' : String(p.stock),
      verifyValidDays: p.verifyValidDays == null ? '' : String(p.verifyValidDays),
      requireServiceDate: !!p.requireServiceDate,
      ladderEnabled: p.ladderEnabled !== false,
    });
    wx.pageScrollTo({ scrollTop: 0 });
  },
  onRequireDate(e) { this.setData({ requireServiceDate: !!e.detail.value }); },
  onLadder(e) { this.setData({ ladderEnabled: !!e.detail.value }); },
  cancelEdit() {
    this.setData({
      editingId: '', name: '', priceYuan: '', costYuan: '', imageUrl: '', imageFull: '',
      detailImages: [], sellingPoint: '', description: '', deliveryIndex: 0,
      stock: '', verifyValidDays: '', requireServiceDate: false, ladderEnabled: true,
    });
  },
  submit() {
    const d = this.data;
    if (d.submitting) return;
    if (!d.categories.length) { wx.showToast({ title: '平台还没有可选类目，请联系平台客服', icon: 'none' }); return; }
    if (!d.name.trim()) { wx.showToast({ title: '请填写商品名称', icon: 'none' }); return; }
    const priceFen = productYuanToFen(d.priceYuan);
    const costFen = productYuanToFen(d.costYuan);
    if (priceFen === null || priceFen <= 0) { wx.showToast({ title: '售价需大于0，最多两位小数', icon: 'none' }); return; }
    if (costFen === null) { wx.showToast({ title: '请填写成本，最多两位小数', icon: 'none' }); return; }
    if (costFen >= priceFen) { wx.showToast({ title: '成本价需低于售价', icon: 'none' }); return; }
    // 预约字段解析：留空 = 不限库存 / 长期有效（发送 null，服务端按「清空」语义处理）
    const stockRaw = String(d.stock == null ? '' : d.stock).trim();
    let stock = null;
    if (stockRaw !== '') {
      const n = Number(stockRaw);
      if (!Number.isSafeInteger(n) || n < 0) { wx.showToast({ title: '库存须为非负整数（留空=不限）', icon: 'none' }); return; }
      stock = n;
    }
    const vdRaw = String(d.verifyValidDays == null ? '' : d.verifyValidDays).trim();
    let verifyValidDays = null;
    if (vdRaw !== '') {
      const n = Number(vdRaw);
      if (!Number.isSafeInteger(n) || n < 1 || n > 365) { wx.showToast({ title: '核销有效期须为 1~365 天（留空=长期）', icon: 'none' }); return; }
      verifyValidDays = n;
    }
    const body = {
      categoryId: d.categories[d.catIndex].id,
      name: d.name.trim(),
      priceFen,
      costFen,
      deliveryType: d.deliveryTypes[d.deliveryIndex].key,
      imageUrl: d.imageUrl,
      detailImages: d.detailImages.map((x) => x.url),
      sellingPoint: d.sellingPoint.trim(),
      description: d.description.trim(),
      stock,
      verifyValidDays,
      requireServiceDate: !!d.requireServiceDate,
      ladderEnabled: d.ladderEnabled !== false,
    };
    this.setData({ submitting: true });
    const req = d.editingId
      ? api.post('/api/merchant/products/update', { ...body, productId: d.editingId })
      : api.post('/api/merchant/products/create', body);
    req.then(() => {
      wx.showToast({ title: '已提交，等平台审核', icon: 'success' });
      this.cancelEdit();
      this.load();
    }).catch((e) => wx.showToast({ title: e.message, icon: 'none' }))
      .then(() => this.setData({ submitting: false }));
  },
});
