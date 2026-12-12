// ==================== 共享：HTML 转义（唯一真源） ====================
// admin-core.js / merchant-core.js / admin-catalog.js 等页面脚本共用；
// 页面入口（admin.html / merchant.html）须先于各业务脚本引入本文件。
// 用途：凡经 innerHTML 渲染用户/外部内容前转义 & < > " '（' 用 &#39;），
// 防止列表/详情类内插值里注入标签与脚本（P0-1 安全基线）。
const escHtml = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
