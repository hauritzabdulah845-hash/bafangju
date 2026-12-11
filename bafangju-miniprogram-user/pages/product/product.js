const api = require('../../utils/api');
const bizdate = require('../../utils/bizdate');
const app = getApp();

Page({
  data: {
    p: null, ladder: [], agreed: false, submitting: false, selectedAddress: null, ads: [],
    // 预约型商品：服务日期选择（min=北京今天，max=+365 天，与服务端校验一致）
    serviceDate: '', dateMin: '', dateMax: '',
    dividendAvailableFen: 0, dividendAvailableYuan: '0.00', dividendUse: '',
  },
  onLoad(q) {
    this.productId = q.id;
    const today = bizdate.today(); // 北京今天 YYYY-MM-DD
    // 最晚可约 +365 天（与服务端 normalizeServiceDate 上限一致）；Date.UTC 自动进位月份
    const [y, m, d] = today.split('-').map(Number);
    this.setData({
      dateMin: today,
      dateMax: new Date(Date.UTC(y, m - 1, d + 365)).toISOString().slice(0, 10),
    });
    this.browseStarted = false;
    this.browseTimer = null;
    // 广告归因：从视频观看页跳转时带来源；否则读 24 小时内最近一次观看（超时不归因）
    this.sourceVideoId = String(q.sourceVideoId || '');
    if (!this.sourceVideoId) {
      try {
        const last = wx.getStorageSync('bfj_source_video');
        if (last && last.id && Date.now() - (last.ts || 0) < 24 * 3600 * 1000) this.sourceVideoId = last.id;
      } catch (_) { /* 存储不可用不阻断下单 */ }
    }
  },
  onShow() {
    this.load();
    this.loadDividendBalance();
    this.startBrowseTask();
    // 从地址页选择返回
    if (app.globalData.selectedAddress) {
      this.setData({ selectedAddress: app.globalData.selectedAddress });
      app.globalData.selectedAddress = null;
    }
  },
  onHide() { clearTimeout(this.browseTimer); },
  onUnload() { clearTimeout(this.browseTimer); },
  // 浏览商品任务：进入商品页自动开始，真实停留 15 秒后由服务端校验完成
  startBrowseTask() {
    const userId = app.globalData.userId;
    if (!userId || this.browseStarted) return;
    this.browseStarted = true;
    const today = bizdate.today();
    api.post('/api/tasks/browse-start', { userId, productId: this.productId, date: today })
      .then(() => {
        this.browseTimer = setTimeout(() => {
          api.post('/api/tasks/browse-finish', { userId, productId: this.productId, date: today })
            .then((r) => wx.showToast({ title: `浏览任务完成 +${r.reward} 贡献值`, icon: 'success' }))
            .catch(() => {}); // 未满 15 秒（如锁屏）静默，次日可再试
        }, 15100);
      }).catch(() => { this.browseStarted = false; });
  },
  load() {
    const userId = app.globalData.userId;
    api.get(`/api/products/${this.productId}?userId=${userId}`).then((raw) => {
      const p = {
        ...raw,
        nextPayYuan: raw.pricingReview ? '待核对' : api.fen2yuan(raw.nextPayFen),
        priceYuan: api.fen2yuan(raw.priceFen),
        img: raw.imageUrl ? api.BASE_URL + raw.imageUrl : '',
        detailImagesFull: (Array.isArray(raw.detailImages) ? raw.detailImages : []).filter((url) => typeof url === 'string' && /^\/(img|uploads)\/[\w\-./]+$/i.test(url) && !url.includes('..')).map((url) => api.BASE_URL + url),
        // 商家文案为纯文本：按换行拆段，避免在 WXML 里渲染任何 HTML。
        descriptionParas: String(raw.description || '').split(/\n+/).map((x) => x.trim()).filter(Boolean).map((text, id) => ({ id, text })),
      };
      const cur = p.myStep;
      const steps = (p.ladderExampleFen || []).map((fen, i) => {
        const step = i + 1;
        // 状态互斥：已走过 > 下一单 > 未开始；让利段（第 n+1..n+4 单）额外标注折扣
        const cls = step <= cur ? 'past' : (step === cur + 1 ? 'next' : '');
        // 节省额：以标价（全价段）为基准
        const baseFen = (p.ladderExampleFen || [])[0] || fen;
        const save = (baseFen - fen) / 100;
        const discount = step > p.n ? ('省' + Math.round((1 - fen / baseFen) * 100) + '%') : '';
        const label = cls === 'next' ? '下一单'
          : (cls === 'past' ? '✓ 第' + step + '单' : '第' + step + '单');
        return { step, price: '¥' + api.fen2yuan(fen), saveYuan: save > 0 ? save : 0, cls, label, discount };
      });
      // 排版：格数 ≤5 一行排完；≥6 折成两行（每行 ceil(n/2) 格），避免格子被压成细条
      const total = steps.length;
      const cols = total <= 5 ? total : Math.ceil(total / 2);
      const GAP = 12; // 与 .ladder 的 gap 一致
      const cellWidth = `calc((100% - ${(cols - 1) * GAP}rpx) / ${cols})`;
      this.setData({
        p,
        ladder: steps,
        ladderWrap: total > cols,
        ladderCellWidth: cellWidth,
      });
      this.loadAds();
    });
  },
  loadDividendBalance() {
    if (!app.globalData.userId) return;
    api.get('/api/dividend/my').then((r) => {
      const fen = Number.isSafeInteger(r.dividendBalanceFen) ? Math.max(0, r.dividendBalanceFen) : 0;
      this.setData({ dividendAvailableFen: fen, dividendAvailableYuan: api.fen2yuan(fen) });
    }).catch(() => this.setData({ dividendAvailableFen: 0, dividendAvailableYuan: '0.00', dividendUse: '' }));
  },
  onDividendInput(e) { this.setData({ dividendUse: String(e.detail.value || '') }); },
  // 详情页广告位（商家投放，曝光上报一次）
  loadAds() {
    const userId = app.globalData.userId;
    api.get('/api/ads?position=detail&userId=' + userId).then((list) => {
      const ads = (list || []).map((a) => ({ ...a, fullImage: a.imageUrl ? api.BASE_URL + a.imageUrl : '' }));
      this.setData({ ads });
      ads.forEach((a) => api.post('/api/ads/impression', { bookingId: a.bookingId, userId }).catch(() => {}));
    }).catch(() => {});
  },
  onAdTap(e) {
    const bookingId = e.currentTarget.dataset.id;
    api.post('/api/ads/click', { bookingId, userId: app.globalData.userId })
      .then((r) => {
        if (r && r.targetType === 'product' && r.targetId && String(r.targetId) !== String(this.productId)) {
          wx.navigateTo({ url: '/pages/product/product?id=' + r.targetId });
        }
      })
      .catch(() => {});
  },
  toggleAgree() { this.setData({ agreed: !this.data.agreed }); },
  previewHero() {
    const p = this.data.p;
    if (!p || !p.img) return;
    wx.previewImage({ current: p.img, urls: [p.img, ...(p.detailImagesFull || [])] });
  },
  previewDetailImage(e) {
    const current = e.currentTarget.dataset.url;
    const urls = (this.data.p && this.data.p.detailImagesFull) || [];
    if (current && urls.length) wx.previewImage({ current, urls });
  },
  goRules() { wx.navigateTo({ url: '/pages/rules/rules?from=order' }); },
  goAddress() { wx.navigateTo({ url: '/pages/address/address?mode=select' }); },
  // 下单前统一校验：已登录 + 规则确认 + 预约商品已选服务日期 + 快递商品已选地址
  precheck() {
    if (!this.data.p) { wx.showToast({ title: '商品信息加载中', icon: 'none' }); return false; }
    if (!this.data.agreed) { wx.showToast({ title: '请先阅读并确认规则', icon: 'none' }); return false; }
    const p = this.data.p;
    const use = String(this.data.dividendUse || '').trim();
    if (use && !/^\d+(?:\.\d{0,2})?$/.test(use)) { wx.showToast({ title: '抵扣金额最多两位小数', icon: 'none' }); return false; }
    const useFen = use ? Math.round(Number(use) * 100) : 0;
    if (!Number.isSafeInteger(useFen) || useFen > this.data.dividendAvailableFen || (p && useFen >= p.nextPayFen)) {
      wx.showToast({ title: '余额不足或微信实付少于1分', icon: 'none' }); return false;
    }
    if (p && p.pricingReview) { wx.showToast({ title: '历史进度或价格待核对，请联系客服', icon: 'none' }); return false; }
    // 预约型商品必须选服务日期（服务端同样强校验，此处先给即时反馈）
    if (p && p.requireServiceDate && !this.data.serviceDate) {
      wx.showToast({ title: '请选择服务日期', icon: 'none' });
      return false;
    }
    if (p && (p.deliveryType || 'express') === 'express' && !this.data.selectedAddress) {
      wx.showToast({ title: '请先选择收货地址', icon: 'none' });
      this.goAddress();
      return false;
    }
    return true;
  },
  submit() {
    if (this.data.submitting) return;
    if (!this.precheck()) return;
    // 下单强制登录：未登录/会话失效先静默重登再提交
    app.ensureLogin((ok) => {
      if (!ok) return;
      this.doSubmit();
    });
  },
  doSubmit() {
    this.setData({ submitting: true });
    const userId = app.globalData.userId;
    const addressId = (this.data.selectedAddress || {}).id;
    // 记录规则版本确认（V3.3 §5.2-1：首次下单强制，留档版本号）；服务端未确认会拒绝下单
    api.post('/api/user/rules/confirm', { version: app.globalData.rulesVersion || '', source: 'order', clientRevision: 'product-wallet-1' })
      .then(() => api.post('/api/orders', {
        userId, productId: this.productId, addressId, clientRevision: 'product-wallet-1',
        idempotencyKey: 'mp' + Date.now(),
        sourceVideoId: this.sourceVideoId || '',
        // 服务日期：预约型必填；非预约用户选了也带上（服务端校验后留存，订单卡可展示）
        serviceDate: this.data.serviceDate || '',
        dividendUseFen: this.data.dividendUse ? Math.round(Number(this.data.dividendUse) * 100) : 0,
      }))
      .then(({ order }) => {
        if (this.sourceVideoId) { try { wx.removeStorageSync('bfj_source_video'); } catch (_) { /* 忽略 */ } }
        const balance = api.fen2yuan(order.dividendUseFen || 0);
        const wechat = api.fen2yuan(order.paidFen);
        return new Promise((resolve) => wx.showModal({
          title: '确认订单支付',
          content: `微信支付 ¥${wechat}，消费余额抵扣 ¥${balance}。取消后订单仍待支付，余额暂时占用，超时关单后释放。`,
          confirmText: '微信支付',
          success: (r) => { if (r.confirm) resolve(this.pay(order.id)); else { wx.navigateTo({ url: '/pages/orders/orders' }); resolve(); } },
          fail: () => { wx.navigateTo({ url: '/pages/orders/orders' }); resolve(); },
        }));
      })
      .catch((e) => {
        wx.showToast({ title: e.message, icon: 'none' });
        if (e.message && e.message.includes('规则')) app.loadConfig();
        if (e.message && e.message.includes('登录')) app.globalData.token = '';
        this.loadDividendBalance();
      })
      .finally(() => this.setData({ submitting: false }));
  },
  /** 支付：真实模式唤起微信支付，模拟模式直接入账；随后轮询订单状态，成功后进支付结果页 */
  pay(orderId) {
    return api.payOrder(orderId)
      .then(() => api.waitPaid(orderId))
      .then((o) => {
        const paid = !!(o && o.status && o.status !== 'pending_pay');
        if (paid) {
          // 支付结果页：展示本单实付/步位、下一单实付、周期进度
          wx.redirectTo({ url: '/pages/pay-result/pay-result?orderId=' + orderId });
          return;
        }
        wx.showToast({ title: '支付确认中，请稍后查看订单', icon: 'none' });
        this.load();
      });
  },
});
