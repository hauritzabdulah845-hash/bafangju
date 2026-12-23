'use strict';

/**
 * 本地生活商户域：仅维护门店展示、平台确认的优惠文本与商户自设的到店优惠比例。
 * 与电商商家 merchants 完全分表、分账号、分 API；不接产品、订单、券核销、平台收费或结算。
 */
const crypto = require('node:crypto');
const adminAuth = require('./adminAuth');
const { audit } = require('../store');

const PROFILE_FIELDS = ['name', 'contact', 'category', 'address', 'lat', 'lng', 'phone', 'intro',
  'memberOffer', 'discountPercent', 'businessHours', 'coverUrl', 'galleryUrls'];
// 商户自助可维护字段（discountPercent 为商户自设到店优惠比例，整数百分比，0=未设置）。
const PUBLIC_PROFILE_FIELDS = ['coverUrl', 'galleryUrls', 'intro', 'businessHours', 'phone', 'address', 'lat', 'lng', 'discountPercent'];
function discountPercent(input) {
  if (input === null || input === undefined || (typeof input === 'string' && input.trim() === '')) return 0;
  const n = typeof input === 'string' && /^\d+$/.test(input.trim()) ? Number(input.trim())
    : typeof input === 'number' ? input : NaN;
  if (!Number.isInteger(n) || n < 0 || n > 100) throw new Error('到店优惠比例须为 0 至 100 的整数百分比（0 表示未设置）');
  return n;
}
const coord = (v, min, max, key) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${key} 坐标无效`);
  return n;
};
function gallery(input) {
  const values = Array.isArray(input) ? input : [];
  if (values.length > 9) throw new Error('门店相册最多 9 张');
  const out = values.map((v) => String(v || '').trim()).filter(Boolean);
  for (const url of out) if (!/^\/uploads\/[A-Za-z0-9._-]+$/.test(url)) throw new Error('相册仅支持本站上传的图片');
  return [...new Set(out)];
}
function sanitize(input = {}) {
  const patch = {};
  const has = (k) => Object.prototype.hasOwnProperty.call(input, k);
  if (has('name')) {
    const v = String(input.name || '').trim();
    if (!v || v.length > 60) throw new Error('商户名称必填且最多 60 字');
    patch.name = v;
  }
  for (const key of ['contact', 'category', 'address', 'phone', 'intro', 'memberOffer', 'businessHours']) {
    if (!has(key)) continue;
    const v = String(input[key] || '').trim();
    const max = key === 'memberOffer' ? 200 : key === 'intro' ? 120 : key === 'address' ? 160 : 60;
    if (v.length > max) throw new Error(`${key === 'memberOffer' ? '会员到店优惠' : key === 'intro' ? '门店简介' : key}最多 ${max} 字`);
    patch[key] = v;
  }
  if (has('lat')) patch.lat = coord(input.lat, -90, 90, '纬度');
  if (has('lng')) patch.lng = coord(input.lng, -180, 180, '经度');
  if (has('coverUrl')) {
    const url = String(input.coverUrl || '').trim();
    if (url && !/^\/uploads\/[A-Za-z0-9._-]+$/.test(url)) throw new Error('店招照片仅支持本站上传的图片');
    patch.coverUrl = url;
  }
  if (has('galleryUrls')) patch.galleryUrls = gallery(input.galleryUrls);
  if (has('discountPercent')) patch.discountPercent = discountPercent(input.discountPercent);
  return patch;
}
function importLegacyOffers(db) {
  let imported = 0;
  for (const old of db.merchants.all()) {
    if (!String(old.memberOffer || '').trim()) continue;
    if (db.localMerchants.where((m) => m.legacySourceId === String(old.id)).length) {
      db.merchants.update(old.id, { memberOffer: '' });
      continue;
    }
    db.localMerchants.insert({
      name: old.name || '本地生活商户', contact: old.contact || '', category: old.category || '',
      address: old.address || '', lat: old.lat ?? null, lng: old.lng ?? null, phone: old.phone || '',
      intro: old.intro || '', memberOffer: old.memberOffer || '', discountPercent: 0, businessHours: old.businessHours || '',
      coverUrl: old.coverUrl || '', galleryUrls: Array.isArray(old.galleryUrls) ? old.galleryUrls : [],
      status: old.status === 'disabled' ? 'disabled' : 'active', username: '', passwordHash: '', token: '',
      legacySourceId: String(old.id), createdAt: old.createdAt || new Date().toISOString(),
      createdBy: 'legacy-import',
    });
    // 切断旧档案中的重复字段，后续只有 localMerchants 是本地生活优惠的事实来源。
    db.merchants.update(old.id, { memberOffer: '' });
    imported++;
  }
  return imported;
}
function publicList(db) {
  return db.localMerchants.where((m) => m.status === 'active'
      && (String(m.memberOffer || '').trim() || Number(m.discountPercent) > 0))
    .map((m) => ({
      id: m.id, name: m.name || '', category: m.category || '', address: m.address || '', phone: m.phone || '',
      coverUrl: m.coverUrl || '', intro: m.intro || '', businessHours: m.businessHours || '',
      memberOffer: String(m.memberOffer || '').trim(), discountPercent: Number(m.discountPercent) || 0,
    }))
    .sort((a, b) => a.category.localeCompare(b.category, 'zh-Hans') || a.name.localeCompare(b.name, 'zh-Hans'))
    .slice(0, 300);
}
function list(db) {
  return db.localMerchants.all().map((m) => ({
    id: m.id, name: m.name, contact: m.contact || '', category: m.category || '', address: m.address || '',
    lat: m.lat ?? null, lng: m.lng ?? null, phone: m.phone || '', intro: m.intro || '',
    memberOffer: m.memberOffer || '', discountPercent: Number(m.discountPercent) || 0,
    businessHours: m.businessHours || '', coverUrl: m.coverUrl || '',
    galleryUrls: Array.isArray(m.galleryUrls) ? m.galleryUrls : [], status: m.status || 'active',
    username: m.username || '', credentialReady: !!m.passwordHash, lastLoginAt: m.lastLoginAt || null,
    createdAt: m.createdAt || null,
  }));
}
function adminCreate(db, input = {}) {
  const patch = sanitize(input);
  if (!patch.name) throw new Error('商户名称必填');
  const username = String(input.username || '').trim();
  if (!username) throw new Error('商户登录账号必填');
  if (db.localMerchants.where((m) => m.name === patch.name).length) throw new Error('本地生活商户名称已存在');
  if (db.localMerchants.where((m) => m.username === username).length) throw new Error('商户登录账号已存在');
  let password = String(input.password || '').trim();
  if (!password) password = crypto.randomBytes(9).toString('base64url');
  if (password.length < 10 || password.length > 128) throw new Error('初始密码长度须为 10 至 128 位');
  const row = db.localMerchants.insert({
    discountPercent: 0, ...patch, username, passwordHash: adminAuth.hashPassword(password), token: '',
    status: 'active', galleryUrls: patch.galleryUrls || [], createdAt: new Date().toISOString(),
    createdBy: String(input.operator || 'admin'),
  });
  audit(db, input.operator || 'admin', 'local_merchant.create', { localMerchantId: row.id, name: row.name, username });
  return { merchant: row, initialPassword: password };
}
function adminUpdate(db, input = {}) {
  const row = db.localMerchants.get(String(input.localMerchantId || input.id || ''));
  if (!row) throw new Error('本地生活商户不存在');
  const patch = sanitize(input);
  const newPassword = input.password === undefined ? '' : String(input.password || '').trim();
  if (newPassword && (newPassword.length < 10 || newPassword.length > 128)) throw new Error('初始密码长度须为 10 至 128 位');
  if (!Object.keys(patch).length && !newPassword) throw new Error('没有需要更新的内容');
  if (patch.name && db.localMerchants.where((m) => m.name === patch.name && m.id !== row.id).length) throw new Error('本地生活商户名称已存在');
  const username = input.username === undefined ? undefined : String(input.username || '').trim();
  if (username !== undefined) {
    if (!username) throw new Error('商户登录账号必填');
    if (db.localMerchants.where((m) => m.username === username && m.id !== row.id).length) throw new Error('商户登录账号已存在');
    patch.username = username;
  }
  const changed = Object.keys(patch).filter((k) => k === 'discountPercent'
    ? (Number(row[k]) || 0) !== patch[k]
    : JSON.stringify(row[k] ?? '') !== JSON.stringify(patch[k]));
  if (!changed.length && !newPassword) return { merchant: row, changed, initialPassword: null };
  if (newPassword) {
    patch.passwordHash = adminAuth.hashPassword(newPassword);
    patch.token = '';
    changed.push('credentials');
  }
  patch.updatedAt = new Date().toISOString();
  db.localMerchants.update(row.id, patch);
  audit(db, input.operator || 'admin', 'local_merchant.update', { localMerchantId: row.id, fields: changed,
    ...(changed.includes('discountPercent') ? { discountPercent: patch.discountPercent } : {}) });
  return { merchant: db.localMerchants.get(row.id), changed, initialPassword: newPassword || null }; 
}
function adminSetStatus(db, { localMerchantId, status, operator = 'admin' }) {
  const row = db.localMerchants.get(String(localMerchantId || ''));
  if (!row) throw new Error('本地生活商户不存在');
  if (!['active', 'disabled'].includes(status)) throw new Error('状态无效');
  row.status = status;
  if (status !== 'active') row.token = '';
  audit(db, operator, 'local_merchant.status', { localMerchantId: row.id, status });
  return row;
}
function adminResetPassword(db, { localMerchantId, password, operator = 'admin' }) {
  const row = db.localMerchants.get(String(localMerchantId || ''));
  if (!row) throw new Error('本地生活商户不存在');
  const initialPassword = String(password || '').trim() || crypto.randomBytes(9).toString('base64url');
  if (initialPassword.length < 10 || initialPassword.length > 128) throw new Error('初始密码长度须为 10 至 128 位');
  row.passwordHash = adminAuth.hashPassword(initialPassword);
  row.token = '';
  audit(db, operator, 'local_merchant.reset_password', { localMerchantId: row.id });
  return { merchant: row, initialPassword };
}
function login(db, { username, password } = {}) {
  const key = String(username || '').trim();
  const row = db.localMerchants.where((m) => m.username === key)[0];
  if (!row || row.status !== 'active' || !row.passwordHash || !adminAuth.verifyPassword(password || '', row.passwordHash)) {
    throw new Error('账号或密码错误');
  }
  const token = crypto.randomBytes(32).toString('hex');
  db.localMerchants.update(row.id, { token, lastLoginAt: new Date().toISOString() });
  audit(db, `local_merchant:${row.id}`, 'local_merchant.login', { username: row.username });
  return { merchant: row, token };
}
function byToken(db, token) {
  return token ? db.localMerchants.where((m) => m.token === token && m.status === 'active')[0] || null : null;
}
function logout(db, row) {
  if (!row) return;
  row.token = '';
  audit(db, `local_merchant:${row.id}`, 'local_merchant.logout', {});
}
function updateOwnProfile(db, row, input = {}) {
  const patch = sanitize(Object.fromEntries(PUBLIC_PROFILE_FIELDS.filter((k) => input[k] !== undefined).map((k) => [k, input[k]])));
  if (!Object.keys(patch).length) throw new Error('没有需要更新的内容');
  db.localMerchants.update(row.id, { ...patch, updatedAt: new Date().toISOString() });
  audit(db, `local_merchant:${row.id}`, 'local_merchant.profile_update', { fields: Object.keys(patch),
    ...(Object.hasOwn(patch, 'discountPercent') ? { discountPercent: patch.discountPercent } : {}) });
  return db.localMerchants.get(row.id);
}
function profile(row) {
  return Object.fromEntries([...PROFILE_FIELDS, 'id', 'status', 'username'].map((k) => [k,
    k === 'discountPercent' ? (Number(row[k]) || 0) : (row[k] ?? (k === 'lat' || k === 'lng' ? null : ''))]));
}
module.exports = { PROFILE_FIELDS, PUBLIC_PROFILE_FIELDS, sanitize, importLegacyOffers, publicList, list, adminCreate, adminUpdate, adminSetStatus, adminResetPassword, login, byToken, logout, updateOwnProfile, profile };
