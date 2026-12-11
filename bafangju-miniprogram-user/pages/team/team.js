// 我的团队：直推成员汇总 + 等级/有效人数（等级只作权益资格，不作计酬依据）
const api = require('../../utils/api');
const content = require('../../utils/content');
const time = require('../../utils/time');
const app = getApp();

Page({
  data: { members: [], level: null, loading: true, error: '', ct: {} },
  onShow(waitAttempt) {
    // 重试按钮 bindtap 会传入事件对象，只有内部定时重试传数字次数
    const attempt = typeof waitAttempt === 'number' ? waitAttempt : 0;
    if (!app.globalData.userId) {
      // 登录等待设上限（约 6 秒），超时进入错误状态供手动重试，避免无限“加载中”
      if (attempt >= 10) {
        this.setData({ loading: false, error: '登录状态确认超时，请重试' });
        return;
      }
      setTimeout(() => this.onShow(attempt + 1), 600);
      return;
    }
    this.setData({ loading: true, error: '' });
    content.ready().then(() => this.applyContent());
    return Promise.all([
      api.get('/api/user/promotion/team?userId=' + app.globalData.userId),
      api.get('/api/user/level').catch(() => null),
    ]).then(([list, level]) => {
      this.setData({
        members: (list || []).map((m, i) => ({ ...m, idx: i + 1, joinedText: time.formatTime(m.joinedAt) || '未知' })),
        level: level || null,
        loading: false,
      });
    }).catch(() => this.setData({ loading: false, error: '团队列表加载失败，请重试' }));
  },
  // 后台配置了就用后台文案，未配置保留内置文案
  applyContent() {
    this.setData({ ct: content.pick(['team.note']) });
  },
});
