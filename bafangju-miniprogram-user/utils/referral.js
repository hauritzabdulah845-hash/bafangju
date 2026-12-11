// 分享链接和小程序码由本项目生成，inviter/scene 均是邀请人的用户 ID，不是手工邀请码。
function inviterIdFromQuery(query) {
  if (!query) return '';
  let raw = query.inviter == null ? '' : String(query.inviter).trim();
  if (!raw && query.scene != null) {
    let scene = String(query.scene).trim();
    try { scene = decodeURIComponent(scene).trim(); } catch (_) { return ''; }
    const match = scene.match(/(?:^|&)(?:inviter|i)=([^&]+)/i);
    raw = match ? match[1].trim() : scene;
  }
  // 用户 ID 来自服务端：拒绝空值/过长或带参数分隔符的异常输入。
  return raw && raw.length <= 64 && !/[&?=#\s]/.test(raw) ? raw : '';
}
module.exports = { inviterIdFromQuery };
