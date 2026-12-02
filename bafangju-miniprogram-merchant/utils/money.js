// 商品表单按元输入；转成整数分时不做浮点乘法或静默四舍五入。
function productYuanToFen(value) {
  const text = String(value == null ? '' : value).trim();
  const parts = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!parts) return null;
  const whole = Number(parts[1]);
  if (!Number.isSafeInteger(whole) || whole > Math.floor(Number.MAX_SAFE_INTEGER / 100)) return null;
  const fen = whole * 100 + Number((parts[2] || '').padEnd(2, '0'));
  return Number.isSafeInteger(fen) ? fen : null;
}
module.exports = { productYuanToFen };
