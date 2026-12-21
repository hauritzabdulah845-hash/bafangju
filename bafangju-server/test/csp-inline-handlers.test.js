'use strict';
/**
 * CSP 与内联事件处理器一致性回归用例（2026-12 后台登录事故防回归）。
 *
 * 事故背景：server.js 给 /admin.html、/merchant.html 下发严格 CSP
 * `script-src 'self'`（无 'unsafe-inline'），而这两个页面的交互全部依赖
 * 内联事件处理器（onclick="doLogin()" 等，admin.html 167 处）。
 * 浏览器按 CSP 规范拦截全部内联处理器 → 点「登录」毫无反应、请求根本不发出，
 * 表现为「后台登不上、点了没反应」。
 *
 * 本用例锁定的不变量：**页面里存在内联事件处理器 ⇒ CSP_STRICT 的 script-src
 * 必须包含 'unsafe-inline'**。二者只允许成对出现，防止后续安全加固时
 * 再次只改 CSP 不改页面（或反之），把整个后台点死。
 *
 * 将来若把全部内联 on* 改为外部监听/事件委托（彻底修复方向），
 * 本用例会自动放行（无内联处理器时不再要求 unsafe-inline）。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SERVER_SRC = fs.readFileSync(path.join(ROOT, 'src/server.js'), 'utf8');

/** 后台 HTML 页面（均走 CSP_STRICT） */
const HTML_PAGES = ['public/admin.html', 'public/merchant.html'];
/** 外置 JS 里动态拼 HTML 时同样会生成内联 on* 处理器 */
const JS_DIR = path.join(ROOT, 'public/js');

/** 内联事件处理器：标签/字符串里「空格 + onxxx =」（onclick / onkeydown / oninput / onchange …） */
const INLINE_HANDLER = /\son[a-z]+\s*=/i;

/** 收集所有存在内联事件处理器的文件（相对路径列表） */
function findInlineHandlerFiles() {
  const hits = [];
  for (const rel of HTML_PAGES) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    if (INLINE_HANDLER.test(src)) hits.push(rel);
  }
  for (const name of fs.readdirSync(JS_DIR).filter((f) => f.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(JS_DIR, name), 'utf8');
    if (INLINE_HANDLER.test(src)) hits.push('public/js/' + name);
  }
  return hits;
}

/** 取 CSP_STRICT 的 script-src 值；取不到直接失败（防有人删掉常量绕过本用例） */
function strictScriptSrc() {
  const m = /const CSP_STRICT = "([^"]+)"/.exec(SERVER_SRC);
  assert.ok(m, 'src/server.js 中未找到 CSP_STRICT 定义，CSP 口径被改动，请同步检查本用例');
  const sm = /script-src\s+([^;"]+)/.exec(m[1]);
  assert.ok(sm, 'CSP_STRICT 中未找到 script-src 指令');
  return sm[1];
}

test('后台页面/脚本含内联事件处理器时，CSP_STRICT 的 script-src 必须允许 unsafe-inline', () => {
  const hits = findInlineHandlerFiles();
  const scriptSrc = strictScriptSrc();
  if (hits.length === 0) {
    // 已彻底去除内联处理器：此时可以（且应当）保持严格 script-src
    return;
  }
  assert.ok(
    scriptSrc.includes("'unsafe-inline'"),
    `检测到内联事件处理器（${hits.join('、')}），但 CSP_STRICT 的 script-src 为「${scriptSrc}」，` +
    "缺少 'unsafe-inline'。浏览器会拦截全部 onclick/onkeydown 等内联处理器，" +
    '后台「登录」等所有按钮点击将毫无反应（2026-12 事故）。' +
    '要么给 script-src 加回 \'unsafe-inline\'，要么先移除上述文件中的全部内联 on* 属性。'
  );
});

test('CSP_STRICT 仍覆盖 admin.html 与 merchant.html 两个页面', () => {
  const listBlock = /const CSP_LIST = \[([\s\S]*?)\];/.exec(SERVER_SRC);
  assert.ok(listBlock, 'src/server.js 中未找到 CSP_LIST 定义');
  for (const page of ['/admin.html', '/merchant.html']) {
    assert.ok(
      listBlock[1].includes(page),
      `CSP_LIST 不再覆盖 ${page}：若该页改由其它 CSP 管辖，请同步更新本用例的管辖页面清单`
    );
  }
});
