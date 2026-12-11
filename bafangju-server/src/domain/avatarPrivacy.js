'use strict';
// 仅管理本站文件名；历史外部 CDN 链接不受本系统控制。
const fs = require('node:fs');
const path = require('node:path');
const PUBLIC = /^\/uploads\/([A-Za-z0-9_.-]+\.(?:png|jpe?g|webp))$/i;
const PRIVATE = /^\/private-avatars\/([0-9a-f-]{36}\.(?:png|jpe?g|webp))$/i;
function publicName(url) { const m = PUBLIC.exec(String(url || '')); return m && !m[1].includes('..') ? m[1] : ''; }
function privateName(url) { const m = PRIVATE.exec(String(url || '')); return m ? m[1] : ''; }
function protectLegacy(db, url) {
  const name = publicName(url);
  if (name && !db.protectedAvatarFiles.get(name)) db.protectedAvatarFiles.insert({ id: name, protectedAt: new Date().toISOString() });
}
function legacyCandidates(db) {
  const values = new Set();
  const add = value => { if (publicName(value)) values.add(String(value)); };
  for (const u of db.users.all()) add(u.avatarUrl);
  // 旧版用户素材上传用于头像；历史用户上传无法逐项证明用途，保守隔离并列入核查。
  for (const r of db.contentReviews.all()) if (r.targetType === 'user_upload') add(r.mediaUrl);
  for (const row of db.auditLogs.items) {
    if (row.action !== 'upload.image') continue;
    try {
      const d = typeof row.detail === 'string' ? JSON.parse(row.detail) : row.detail;
      if (d && d.tier === 'user' && d.purpose === 'material') add(d.url);
    } catch (_) { /* 损坏的审计记录不能推断文件名，需单独核查 */ }
  }
  return [...values];
}
function protectCurrentLegacy(db) {
  for (const url of legacyCandidates(db)) protectLegacy(db, url);
}
function blocksPublic(db, name) {
  return !!db.protectedAvatarFiles.get(name) || db.users.all().some(u => publicName(u.avatarUrl) === name);
}
function safeImage(dir, name) {
  if (!name || path.basename(name) !== name) return null;
  const file = path.join(dir, name);
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const realDir = fs.realpathSync(dir), realFile = fs.realpathSync(file);
    if (path.dirname(realFile) !== realDir) return null;
    return realFile;
  } catch (_) { return null; }
}
function fileForUser(user, publicDir, privateDir) {
  const value = String(user?.avatarUrl || '');
  const pub = publicName(value), priv = privateName(value);
  if (priv) return safeImage(path.join(privateDir, 'avatars'), priv);
  if (pub) return safeImage(publicDir, pub);
  return null;
}
function hasLocalAvatar(user) { return !!(publicName(user?.avatarUrl) || privateName(user?.avatarUrl)); }
module.exports = { publicName, privateName, legacyCandidates, protectLegacy, protectCurrentLegacy, blocksPublic, fileForUser, hasLocalAvatar };
