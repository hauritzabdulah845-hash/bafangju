'use strict';
const { BASE_URL } = require('../../config');
function request(method, path, data) {
  return new Promise((resolve, reject) => {
    const token = wx.getStorageSync('localMerchantToken') || '';
    wx.request({
      url: BASE_URL + path, method, data,
      header: { 'content-type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      success: (res) => {
        if (res.statusCode >= 200 && res.statusCode < 300) return resolve(res.data);
        const error = new Error(res.data && res.data.error || '请求失败');
        error.statusCode = res.statusCode;
        if (res.statusCode === 401 && !['/api/local-merchant/login', '/api/local-merchant/apply', '/api/local-merchant/apply/status'].includes(path)) {
          wx.removeStorageSync('localMerchantToken');
          wx.removeStorageSync('localMerchantId');
        }
        reject(error);
      },
      fail: () => reject(new Error('网络连接失败，请稍后重试')),
    });
  });
}
function uploadImage(filePath) {
  return new Promise((resolve, reject) => {
    wx.getFileSystemManager().readFile({
      filePath, encoding: 'base64',
      success: (file) => request('POST', '/api/upload', { purpose: 'material', dataBase64: file.data })
        .then(resolve, reject),
      fail: reject,
    });
  });
}
module.exports = { get: (path, data) => request('GET', path, data), post: (path, data) => request('POST', path, data), uploadImage };
