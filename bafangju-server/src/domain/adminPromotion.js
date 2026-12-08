'use strict';

const { displayNameOf } = require('./promotion');

// 管理员只读查看已绑定的直属关系；不返回身份证、手机号或未脱敏实名。
function list(db, { parentId, query, page } = {}) {
  const users = db.users.all();
  const byId = new Map(users.map((u) => [String(u.id), u]));
  const parent = parentId ? byId.get(String(parentId)) : null;
  if (parentId && !parent) return null;
  const counts = new Map();
  for (const u of users) {
    if (u.directUserId) {
      const id = String(u.directUserId);
      counts.set(id, (counts.get(id) || 0) + 1);
    }
  }
  const view = (u) => ({
    id: String(u.id),
    displayName: displayNameOf(u),
    inviteCode: u.inviteCode || null,
    directCount: counts.get(String(u.id)) || 0,
    inviterId: u.directUserId ? String(u.directUserId) : null,
    inviterName: u.directUserId && byId.has(String(u.directUserId)) ? displayNameOf(byId.get(String(u.directUserId))) : null,
    boundAt: u.boundAt || null,
  });
  const keyword = String(query || '').trim().toLowerCase().slice(0, 100);
  const filtered = users.filter((u) => !parent || String(u.directUserId || '') === String(parent.id))
    .map(view)
    .filter((u) => !keyword || [u.id, u.displayName, u.inviteCode].some((s) => String(s || '').toLowerCase().includes(keyword)))
    .sort((a, b) => a.id.localeCompare(b.id, 'zh-CN', { numeric: true }));
  const pageSize = 50;
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const n = Number(page);
  const currentPage = Math.min(totalPages, Number.isSafeInteger(n) && n > 0 ? n : 1);
  return { parent: parent ? view(parent) : null, items: filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize), total: filtered.length, page: currentPage, totalPages, pageSize };
}

module.exports = { list };
