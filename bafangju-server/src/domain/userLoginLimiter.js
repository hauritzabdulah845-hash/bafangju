'use strict';
/**
 * 用户端登录限流（/api/user/login）：进程内滑动窗口，双维度 + 兜底。
 *
 * 与管理后台 loginLimiter 的差异（用户登录频次远高于管理后台）：
 * - 全局每 IP 每分钟放行 60 次（管理后台 30 次）：小程序每日多次冷启动首次登录，
 *   突发登录不应被全局限速误伤；仍防止单 IP 脚本化刷号/刷登录；
 * - 单 IP 登录失败 20 次/10 分钟 → 锁 5 分钟；
 * - 单账号（deviceId / 登录 code 视作账号键——code 未验证时不可知真实身份，
 *   按 code 哈希维度锁）登录失败 10 次/10 分钟 → 锁 10 分钟；
 * - 失败计数写 audit `user.login_failed`，审计动作受后台 AUDIT_META 覆盖；
 * - 429 只拒绝本次请求，不触及会话，避免「限流 → 强制登出」连锁。
 *
 * 部署提示：状态只存在内存中，进程重启即清零；多实例部署需换共享存储。
 */
const LIMITS = {
  perIp: { max: 20, windowMs: 10 * 60_000, lockMs: 5 * 60_000 },
  perAccount: { max: 10, windowMs: 10 * 60_000, lockMs: 10 * 60_000 },
  globalPerIp: { max: 60, windowMs: 60_000 },
};

function _prune(map, now) {
  for (const [k, v] of map) {
    if (v.lockedUntil && v.lockedUntil > now) continue;   // 锁定期间保留，过期才删
    if (v.resetAt <= now) map.delete(k);
  }
}
const ipFail = new Map();    // key=ip
const accFail = new Map();   // key=规范化账号键（user:dev:xxx / user:code:xxx / user:nickname:xxx）
const ipGlobal = new Map();  // key=ip，所有登录尝试计数（成功+失败）
setInterval(() => {
  const n = Date.now();
  _prune(ipFail, n); _prune(accFail, n); _prune(ipGlobal, n);
}, 60_000).unref();

function _hit(map, key, cfg, now) {
  const rec = map.get(key) || { count: 0, resetAt: now + cfg.windowMs };
  if (now > rec.resetAt) { rec.count = 0; rec.resetAt = now + cfg.windowMs; }
  rec.count += 1;
  map.set(key, rec);
  return rec;
}

function _lockRemainSec(map, key, now) {
  const rec = map.get(key);
  if (!rec || !rec.lockedUntil) return null;
  if (rec.lockedUntil <= now) { map.delete(key); return null; }
  return Math.ceil((rec.lockedUntil - now) / 1000);
}

/** 返回剩余锁定秒数，未锁返回 null */
function checkAllowed({ ip, accountKey }) {
  const now = Date.now();
  const normKey = String(accountKey || '').trim().toLowerCase() || 'none';

  // 1) 全局限速：60 次/分钟/IP（成功+失败都计数，防高速打/刷号）
  const g = _hit(ipGlobal, ip, LIMITS.globalPerIp, now);
  if (g.count > LIMITS.globalPerIp.max) {
    return { retryAfterSec: Math.max(1, Math.ceil((g.resetAt - now) / 1000)), reason: 'global' };
  }
  // 2) IP / 账号是否处于锁定期
  const ipLock = _lockRemainSec(ipFail, ip, now);
  if (ipLock) return { retryAfterSec: ipLock, reason: 'ip' };
  const accLock = _lockRemainSec(accFail, normKey, now);
  if (accLock) return { retryAfterSec: accLock, reason: 'account' };
  return null;
}

/** 登录失败：累加窗口计数，超限即进入锁定期 */
function recordFailure({ ip, accountKey }) {
  const now = Date.now();
  const normKey = String(accountKey || '').trim().toLowerCase() || 'none';
  const r1 = _hit(ipFail, ip, LIMITS.perIp, now);
  if (r1.count >= LIMITS.perIp.max) r1.lockedUntil = now + LIMITS.perIp.lockMs;
  const r2 = _hit(accFail, normKey, LIMITS.perAccount, now);
  if (r2.count >= LIMITS.perAccount.max) r2.lockedUntil = now + LIMITS.perAccount.lockMs;
  return { ipLocked: !!r1.lockedUntil, accountLocked: !!r2.lockedUntil };
}

/** 登录成功：清零该 IP + 账号的失败计数（不清全局窗口计数） */
function recordSuccess({ ip, accountKey }) {
  const normKey = String(accountKey || '').trim().toLowerCase() || 'none';
  ipFail.delete(ip);
  accFail.delete(normKey);
}

/** 测试/运维钩子：清空所有状态 */
function _reset() { ipFail.clear(); accFail.clear(); ipGlobal.clear(); }

module.exports = { checkAllowed, recordFailure, recordSuccess, _reset, LIMITS };
