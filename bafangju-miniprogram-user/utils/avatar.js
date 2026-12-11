// 私有头像经带会话头的下载接口获取；不将 token 放入 URL 或持久缓存图片地址。
const { BASE_URL } = require('../config');
function download(path, expectedUserId) {
  const p = String(path || '');
  if (!(p === '/api/user/avatar' || /^\/api\/user\/team-avatar\/[A-Za-z0-9_%.-]+$/.test(p))) return Promise.resolve('');
  const uid = String(expectedUserId || '');
  const token = String(wx.getStorageSync('userToken') || '');
  if (!uid || !token || String(wx.getStorageSync('userId') || '') !== uid) return Promise.resolve('');
  return new Promise((resolve) => {
    wx.downloadFile({
      url: BASE_URL + p,
      header: { Authorization: 'Bearer ' + token },
      success: (r) => {
        const same = String(wx.getStorageSync('userId') || '') === uid && String(wx.getStorageSync('userToken') || '') === token;
        resolve(same && r.statusCode === 200 ? (r.tempFilePath || '') : '');
      },
      fail: () => resolve(''),
    });
  });
}
module.exports = { download };
