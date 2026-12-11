#!/usr/bin/env node
'use strict';
/** 历史头像离线盘点/保守迁移：默认只读；不删除公开文件或处理未知外链。 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const avatar = require('../src/domain/avatarPrivacy');

function tables(db) {
  return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
}
function rows(db, table) {
  if (!tables(db).has(table)) return [];
  const escaped = table.replace(/"/g, '""');
  const cols = db.prepare(`PRAGMA table_info("${escaped}")`).all();
  if (!cols.some(c => c.name === 'data')) return [];
  return db.prepare(`SELECT data FROM "${escaped}"`).all().map(r => { try { return JSON.parse(r.data); } catch (_) { return null; } }).filter(Boolean);
}
function plan(db, publicDir) {
  const userRows = rows(db, 'users'); const candidates = new Map();
  const add = (url, userId) => {
    const name = avatar.publicName(url); if (!name) return;
    if (!candidates.has(url)) candidates.set(url, { url, name, userIds: [], otherTables: [] });
    if (userId != null) candidates.get(url).userIds.push(String(userId));
  };
  for (const u of userRows) add(u.avatarUrl, u.id);
  for (const r of rows(db, 'contentReviews')) if (r.targetType === 'user_upload') add(r.mediaUrl);
  for (const r of rows(db, 'audit')) {
    if (r.action !== 'upload.image') continue;
    try { const d = typeof r.detail === 'string' ? JSON.parse(r.detail) : r.detail; if (d?.tier === 'user' && d.purpose === 'material') add(d.url); } catch (_) {}
  }
  const exclude = new Set(['users','audit','contentReviews','protectedAvatarFiles','userSessions','sqlite_sequence']);
  for (const table of tables(db)) {
    if (exclude.has(table)) continue;
    const records = rows(db, table);
    for (const c of candidates.values()) if (records.some(r => JSON.stringify(r).includes(c.url))) c.otherTables.push(table);
  }
  return [...candidates.values()].map(c => {
    const file = path.join(publicDir, c.name);
    let regularFile = false;
    try { const s = fs.lstatSync(file); regularFile = s.isFile() && !s.isSymbolicLink() && path.dirname(fs.realpathSync(file)) === fs.realpathSync(publicDir); } catch (_) {}
    return { ...c, regularFile, migration: !c.userIds.length ? '历史候选仅封锁' : c.otherTables.length ? '共用引用，须人工核查' : regularFile ? '可在停机备份后复制' : '文件缺失或不安全，须人工核查' };
  });
}
function validateBackup(dbFile, backup) {
  if (!backup || !fs.existsSync(backup) || fs.realpathSync(dbFile) === fs.realpathSync(backup)) throw new Error('必须提供独立数据库备份文件');
  const b = new DatabaseSync(backup, { readOnly: true });
  try {
    const result = Object.values(b.prepare('PRAGMA quick_check').get())[0];
    if (result !== 'ok' || !tables(b).has('users')) throw new Error('备份数据库校验失败');
  } finally { b.close(); }
}
function applyMigration(dbFile, publicDir, privateDir, backup) {
  validateBackup(dbFile, backup);
  const db = new DatabaseSync(dbFile);
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
    db.exec('CREATE TABLE IF NOT EXISTS "protectedAvatarFiles" (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
    const items = plan(db, publicDir);
    const ins = db.prepare('INSERT OR IGNORE INTO "protectedAvatarFiles" (id,data) VALUES (?,?)');
    for (const c of items) ins.run(c.name, JSON.stringify({ id:c.name, protectedAt:new Date().toISOString() }));
    const get = db.prepare('SELECT data FROM users WHERE id=?');
    const update = db.prepare('UPDATE users SET data=? WHERE id=?');
    const target = path.join(privateDir, 'avatars'); fs.mkdirSync(target, { recursive:true, mode:0o700 });
    if (fs.lstatSync(target).isSymbolicLink() || path.dirname(fs.realpathSync(target)) !== fs.realpathSync(privateDir)) throw new Error('头像私有目录不安全');
    let migrated = 0;
    for (const c of items) {
      if (c.migration !== '可在停机备份后复制') continue;
      const src = path.join(publicDir,c.name); const filename = `${crypto.randomUUID()}${path.extname(c.name).toLowerCase()}`;
      const dst = path.join(target, filename);
      // 不跟随源文件符号链接；源文件变化或超限时停止，绝不删除原文件。
      const sourceFd = fs.openSync(src, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      let bytes;
      try { const st = fs.fstatSync(sourceFd); if (!st.isFile() || st.size > 4 * 1024 * 1024) throw new Error('源头像非法或超过 4MB'); bytes = fs.readFileSync(sourceFd); } finally { fs.closeSync(sourceFd); }
      fs.writeFileSync(dst, bytes, { flag:'wx', mode:0o600 });
      // Windows 下只读句柄无法 fsync，需以可写句柄打开。
      const fd = fs.openSync(dst, 'r+'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      for (const id of c.userIds) {
        const row = get.get(id); if (!row) throw new Error('用户记录变化，停止迁移');
        const user = JSON.parse(row.data); if (user.avatarUrl !== c.url) throw new Error('头像记录变化，停止迁移');
        user.avatarUrl = `/private-avatars/${filename}`; update.run(JSON.stringify(user),id); migrated++;
      }
    }
    db.exec('COMMIT');
    return { candidates: items.length, migratedUsers: migrated, conflicts: items.filter(x => x.otherTables.length).length, note:'公开原文件未删除；须验证访问拦截及缓存。' };
  } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
  finally { db.close(); }
}
function main(args) {
  const opt = {}; for (let i=0;i<args.length;i++) {
    const v=args[i]; if (['--apply','--offline'].includes(v)) opt[v]=true;
    else if (['--db','--uploads','--private','--backup'].includes(v) && args[i+1]) opt[v]=args[++i];
    else throw new Error(`未知或缺失参数：${v}`);
  }
  if (!opt['--db'] || !opt['--uploads'] || !fs.existsSync(opt['--db'])) throw new Error('需要已有 --db 和 --uploads；默认只读盘点');
  if (opt['--apply']) {
    if (!opt['--offline'] || !opt['--private'] || !opt['--backup']) throw new Error('迁移必须停机，并提供 --offline --private --backup');
    console.log(JSON.stringify(applyMigration(opt['--db'],opt['--uploads'],opt['--private'],opt['--backup']),null,2));
  } else {
    const db=new DatabaseSync(opt['--db'],{readOnly:true}); try { console.log(JSON.stringify({mode:'read-only', candidates:plan(db,opt['--uploads']), unrecognizedCurrent:rows(db,'users').filter(u => u.avatarUrl && !avatar.publicName(u.avatarUrl) && !avatar.privateName(u.avatarUrl)).map(u => ({userId:u.id, avatarUrl:u.avatarUrl}))},null,2)); } finally { db.close(); }
  }
}
if (require.main === module) { try { main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exitCode=1; } }
module.exports = { plan, applyMigration };
