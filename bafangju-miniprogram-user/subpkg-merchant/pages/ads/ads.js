// 轮播广告（商家端，V4.3 额度制）：平台协助投放 → 商家只看进度与效果
// 历史：V3.7 曾支持商家自助「选位 → 传素材 → 提交审核」，服务端 /api/merchant/adslots/book 已于 V4.3 下线（410），
// 页面却仍在往 410 接口提交，商家只会看到一句报错；现改为只读页 + 明确的下线说明。
// 视频广告（V4.2）仍为商家自助：上传视频、按额度投放、查看效果。
const api = require('../../utils/api');

Page({
  data: {
    my: [],
    summary: null,
    loading: true,
  },
  onShow() {
    const merchantId = getApp().globalData.merchantId;
    if (!merchantId) { wx.reLaunch({ url: '/subpkg-merchant/pages/login/login' }); return; }
    this.load();
  },
  load() {
    const merchantId = getApp().globalData.merchantId;
    api.get('/api/merchant/adslots/mine', { merchantId })
      .then((mine) => {
        this.setData({
          my: ((mine && mine.list) || []).map((b) => ({
            ...b,
            feeYuan: api.fen2yuan(b.feeFen),
            startAtText: b.startAt ? String(b.startAt).slice(0, 10) : '',
            endAtText: b.endAt ? String(b.endAt).slice(0, 10) : '',
          })),
          summary: (mine && mine.summary) || null,
          loading: false,
        });
      })
      .catch(() => this.setData({ loading: false }));
  },
  goAdVideos() { wx.navigateTo({ url: '/subpkg-merchant/pages/ad-videos/ad-videos' }); },
});
