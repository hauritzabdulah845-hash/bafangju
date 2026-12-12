'use strict';
/**
 * 公开只读接口的进程内 TTL 缓存（第二轮补强）：
 * 适用范围 = /api/dividend/pool、/api/stats/public、/api/contribution/value 这类
 * 「完全全局聚合、不含用户会话感知字段」的公共入口。
 *
 * 设计口径：
 * - 仅缓存 200 响应体（4xx/5xx 不缓存，避免将临时故障冻结为长期陈旧响应）；
 * - 仅在无用户会话（匿名）时缓存——接口哪天加上个性化字段也不会被误缓存；
 * - 不缓存带 Set-Cookie 的响应（防止响应携带会话状态的副作用）；
 * - TTL 短（对齐路由现有 Cache-Control 的 max-age），过期回源；
 * - 进程内 Map，内存有界（最多 200 条，按到期顺序惰性剪除）；重启即清零。
 */
function publicCache(ttlMs, maxEntries = 200) {
  const cache = new Map(); // key → { data, expiresAt, cacheControl }

  function sweep() {
    const now = Date.now();
    for (const [k, v] of cache) if (v.expiresAt <= now) cache.delete(k);
    if (cache.size > maxEntries) {
      const sorted = [...cache.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt);
      for (const [k] of sorted.slice(0, cache.size - maxEntries)) cache.delete(k);
    }
  }

  const middleware = (req, res, next) => {
    // 登录态请求不走任何缓存路径（任何个性化风险都不缓存）
    if (req.user) return next();
    if (req.headers['authorization']) return next(); // 带 Authorization 的会话 token：直接回源
    const key = `${req.method} ${req.path}`;
    const now = Date.now();
    const hit = cache.get(key);
    if (hit && hit.expiresAt > now) {
      if (hit.cacheControl) res.set('Cache-Control', hit.cacheControl);
      return res.json(hit.data);
    }
    if (hit) cache.delete(key); // 已过期，丢弃

    const originalJson = res.json.bind(res);
    res.json = (body) => {
      try {
        if (res.statusCode === 200 && !req.user && !res.getHeader('Set-Cookie')) {
          sweep();
          cache.set(key, {
            data: body,
            expiresAt: Date.now() + ttlMs,
            cacheControl: res.getHeader('Cache-Control') || null,
          });
        }
      } catch (_) { /* 缓存失败不阻断响应 */ }
      return originalJson(body);
    };
    next();
  };
  middleware._clear = () => cache.clear();
  return middleware;
}

module.exports = { publicCache };
