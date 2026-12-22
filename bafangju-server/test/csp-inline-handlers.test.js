'use strict';
/**
 * CSP 与页面写法一致性回归用例（2026-12 后台登录事故防回归）。
 *
 * 事故回顾：server.js 曾给 /admin.html、/merchant.html 下发严格 CSP
 * `script-src 'self'`（无 'unsafe-inline'），而当时页面交互全部依赖内联
 * 事件处理器（onclick="doLogin()" 等 167 处）。浏览器按 CSP 规范拦截全部
 * 内联处理器 → 点「登录」毫无反应、请求根本不发出。
 *
 * 此后页面已彻底改造：内联 on* 与 javascript: 链接清零，交互统一走
 * 「数据属性 + document 级事件委托」（admin-core.js / merchant-core.js 分发）：
 *   data-act / data-input / data-change / data-enter / data-img-load / data-img-error
 *   实参放 data-args（JSON 精确类型；$el/$event/$checked token）
 *
 * 本文件锁定三个不变量（成对演进，防止再次只改一边）：
 *   ① 页面与脚本中不存在任何内联 on* 事件属性与 javascript: 链接；
 *   ② CSP_STRICT 的 script-src 不含 'unsafe-inline'（严格姿态不回退）；
 *   ③ 所有 data-* 委托目标均为顶层 function 声明（window[act] 分发可达，
 *      const/let 箭头函数挂不到 window 上，会静默失效）。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SERVER_SRC = fs.readFileSync(path.join(ROOT, 'src/server.js'), 'utf8');

/** 严格 CSP 页面；PAGES 为使用 data-* 委托的大型后台，LOCAL_PAGE 使用标准 addEventListener。 */
const PAGES = ['public/admin.html', 'public/merchant.html'];
const STRICT_PAGES = [...PAGES, 'public/local-merchant.html'];

function scriptsOf(pageRel) {
  const html = fs.readFileSync(path.join(ROOT, pageRel), 'utf8');
  return [...html.matchAll(/<script[^>]+src="([^"]+)"/g)]
    .map((m) => path.posix.join(path.posix.dirname(pageRel), m[1]))
    .map((rel) => rel.replace(/^public\//, 'public/'));
}

/** 读取页面 + 其脚本的全部源码 */
function pageSources(pageRel) {
  const out = [[pageRel, fs.readFileSync(path.join(ROOT, pageRel), 'utf8')]];
  for (const rel of scriptsOf(pageRel)) out.push([rel, fs.readFileSync(path.join(ROOT, rel), 'utf8')]);
  return out;
}

/** 内联事件属性：空格 + onxxx =（属性赋值 el.onx = 不会命中，因为前面是点号） */
const INLINE_HANDLER = /\son[a-z]+\s*=/i;

test('① 后台页面/脚本零内联 on* 与零 javascript: 链接（严格 CSP 前提）', () => {
  const problems = [];
  for (const page of STRICT_PAGES) {
    for (const [rel, src] of pageSources(page)) {
      const handlers = [...src.matchAll(new RegExp(INLINE_HANDLER.source, 'gi'))].map((m) => m[0].trim());
      if (handlers.length) problems.push(`${rel} 存在内联事件属性：${[...new Set(handlers)].join('、')}`);
      if (/javascript:/i.test(src)) problems.push(`${rel} 存在 javascript: 链接（CSP 同样拦截）`);
    }
  }
  assert.deepStrictEqual(problems, [],
    '严格 CSP（script-src 无 unsafe-inline）会把内联 on* 全部点死（2026-12 登录事故）。' +
    '请改为 data-act/data-input/data-change/data-enter + 委托分发（见 admin-core.js / merchant-core.js 头注释）。');
});

test('② CSP_STRICT 的 script-src 不含 unsafe-inline（严格姿态不回退）', () => {
  const m = /const CSP_STRICT = "([^"]+)"/.exec(SERVER_SRC);
  assert.ok(m, 'src/server.js 中未找到 CSP_STRICT 定义');
  const sm = /script-src\s+([^;"]+)/.exec(m[1]);
  assert.ok(sm, 'CSP_STRICT 中未找到 script-src 指令');
  assert.ok(!sm[1].includes("'unsafe-inline'"),
    `CSP_STRICT 的 script-src 为「${sm[1]}」，含 'unsafe-inline'。` +
    '若页面已零内联（①通过）则不应再放开；若想放开，必须先让①失败并给出充分理由——二者必须成对演进。');
  // 管辖范围：CSP_LIST 必须继续覆盖两个后台页
  const listBlock = /const CSP_LIST = \[([\s\S]*?)\];/.exec(SERVER_SRC);
  assert.ok(listBlock, 'src/server.js 中未找到 CSP_LIST 定义');
  for (const page of ['/admin.html', '/merchant.html', '/local-merchant.html']) {
    assert.ok(listBlock[1].includes(page), `CSP_LIST 不再覆盖 ${page}，严格 CSP 会漏防`);
  }
});

test('③ 所有 data-* 委托目标均为顶层 function 声明（window[act] 分发可达）', () => {
  const ATTRS = ['data-act', 'data-input', 'data-change', 'data-enter', 'data-img-load', 'data-img-error'];
  const attrRe = new RegExp(`(?:${ATTRS.join('|')})="([A-Za-z_$][\\w$]*)"`, 'g');
  const problems = [];
  for (const page of PAGES) {
    // 顶层 function 声明（含 async）；const/let 箭头函数挂不到 window，委托会静默失效
    const fns = new Set();
    for (const [, src] of pageSources(page)) {
      for (const line of src.split('\n')) {
        const m = /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/.exec(line);
        if (m) fns.add(m[1]);
      }
    }
    const targets = new Set();
    for (const [, src] of pageSources(page)) {
      for (const m of src.matchAll(attrRe)) targets.add(m[1]);
    }
    assert.ok(targets.size >= 30, `${page} 委托目标解析异常：${targets.size}（属性扫描可能失效）`);
    const missing = [...targets].filter((t) => !fns.has(t)).sort();
    if (missing.length) problems.push(`${page}：${missing.join('、')}`);
  }
  assert.deepStrictEqual(problems, [],
    '以下委托目标不是顶层 function 声明（const/let 箭头函数无法经 window[act] 分发，点击将静默失效）：');
});
