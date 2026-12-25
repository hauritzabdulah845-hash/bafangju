// 我的团队：直推成员汇总 + 等级/有效人数（等级只作权益资格，不作计酬依据）
const api = require('../../utils/api');
const content = require('../../utils/content');
const time = require('../../utils/time');
const app = getApp();

const avatar = require('../../utils/avatar');

Page({
  data: { members: [], level: null, summary: null, loading: true, error: '', ct: {} },
  onShow(waitAttempt) {
    // 重试按钮 bindtap 会传入事件对象，只有内部定时重试传数字次数
    const attempt = typeof waitAttempt === 'number' ? waitAttempt : 0;
    if (!app.globalData.userId) {
      this._teamLoadVersion = (this._teamLoadVersion || 0) + 1;
      this.setData({ members: [], level: null, summary: null });
      // 登录等待设上限（约 6 秒），超时进入错误状态供手动重试，避免无限“加载中”
      if (attempt >= 10) {
        this.setData({ loading: false, error: '登录状态确认超时，请重试' });
        return;
      }
      this._teamRetryTimer = setTimeout(() => this.onShow(attempt + 1), 600);
      return;
    }
    const userId = String(app.globalData.userId);
    const version = this._teamLoadVersion = (this._teamLoadVersion || 0) + 1;
    this.setData({ loading: true, error: '', members: [], level: null, summary: null });
    content.ready().then(() => this.applyContent());
    return Promise.all([
      api.get('/api/user/promotion/team?userId=' + userId),
      api.get('/api/user/level').catch(() => null),
      // 汇总接口随本版上线；旧服务器无此接口时静默隐藏汇总卡，不拖垮团队列表
      api.get('/api/user/promotion/team-summary').catch(() => null),
    ]).then(([list, level, summary]) => {
      if (this._teamLoadVersion !== version || String(app.globalData.userId) !== userId) return;
      this.setData({
        members: (list || []).map((m, i) => ({ ...m, idx: i + 1, avatarFull: '', joinedText: time.formatTime(m.joinedAt) || '未知' })),
        level: level || null,
        summary: summary && typeof summary.directCount === 'number' ? summary : null,
        loading: false,
      });
      (list || []).forEach((m, i) => {
        if (m.profileShared !== true || !m.avatarUrl) return;
        avatar.download(m.avatarUrl, userId).then((file) => {
          if (this._teamLoadVersion !== version || String(app.globalData.userId) !== userId || !file) return;
          if (!this.data.members[i] || this.data.members[i].id !== m.id) return;
          this.setData({ [`members[${i}].avatarFull`]: file });
        }).catch(() => {});
      });
    }).catch(() => {
      if (this._teamLoadVersion === version && String(app.globalData.userId) === userId) this.setData({ loading: false, error: '团队列表加载失败，请重试' });
    });
  },
  onHide() {
    if (this._teamRetryTimer) clearTimeout(this._teamRetryTimer);
    this._teamRetryTimer = null;
    this._teamLoadVersion = (this._teamLoadVersion || 0) + 1;
    this.setData({ members: [], level: null, summary: null });
  },
  onAvatarError(e) {
    const index = Number(e.currentTarget.dataset.index);
    if (!Number.isInteger(index) || index < 0 || index >= this.data.members.length) return;
    this.setData({ [`members[${index}].avatarFull`]: '' });
  },
  // 后台配置了就用后台文案，未配置保留内置文案
  applyContent() {
    this.setData({ ct: content.pick(['team.note']) });
  },
});
