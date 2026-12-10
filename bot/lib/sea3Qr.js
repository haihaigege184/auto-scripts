'use strict';
/**
 * sea3Qr.js — sea3 二维码 data-URI 解析纯函数（D4，可独立单测）
 * 输入 sea3 get_login_qrcode 的响应，输出 PNG Buffer；任何异常 fail-closed 返回 null。
 */
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];

/**
 * 从 get_login_qrcode 响应里解析 PNG Buffer。
 * @param {object|string} resp 完整响应对象（{data:{qrcode_base64}}) 或裸 base64/data-uri 字符串
 * @returns {Buffer|null} PNG Buffer；无效返回 null
 */
function parseQrPng(resp) {
  try {
    let b64 = '';
    if (typeof resp === 'string') b64 = resp;
    else if (resp && typeof resp === 'object') {
      // 兼容 QQ 3.2.35+ 的嵌套 qrcodeInfo/qrCodeInfo（见 Rosmontis extractQrCodeBase64）
      const d = resp.data && typeof resp.data === 'object' ? resp.data : resp;
      b64 = d.qrcode_base64 || d.qrcode || d.base64 || '';
      if (!b64) {
        for (const k of ['qrcodeInfo', 'qrCodeInfo', 'result', 'info']) {
          const nested = d[k];
          if (nested && typeof nested === 'object') {
            b64 = nested.qrcode_base64 || nested.pngBase64 || nested.qrcodeImage || nested.qrCodeImage || '';
            if (b64) break;
          }
        }
      }
    }
    if (!b64 || typeof b64 !== 'string') return null;
    // data:image/png;base64,xxx 或 data:image/xxx;base64,xxx
    const m = b64.match(/^data:image\/[^;]+;base64,(.+)$/s);
    const raw = m ? m[1] : b64;
    if (!raw || raw.length < 100) return null;
    const buf = Buffer.from(raw, 'base64');
    if (buf.length < 8) return null;
    for (let i = 0; i < PNG_MAGIC.length; i++) {
      if (buf[i] !== PNG_MAGIC[i]) return null;
    }
    return buf;
  } catch (e) { return null; }
}

/**
 * 二维码缓存决策：判断这次 /api/sea3/qr.png 请求是否需要向 Rosmontis 生成新码。
 * 纯函数、无副作用，便于单测锁定"4s 定时拉取不换码 / 手动刷新或过期才换码"。
 * @param {{buf: *, ts: number}} cache 当前缓存 {buf, ts}
 * @param {boolean} force 是否显式要求刷新（前端 refresh=1）
 * @param {number} now 当前时间戳(ms)
 * @param {number} ttl 缓存有效期(ms)
 * @returns {boolean} true=需要生成新码
 */
function shouldRefreshQr(cache, force, now, ttl) {
  if (force === true) return true;
  if (!cache || !cache.buf || !cache.ts) return true;
  if (typeof now !== 'number' || typeof ttl !== 'number' || ttl <= 0) return true;
  return (now - cache.ts) >= ttl;
}

module.exports = { parseQrPng, PNG_MAGIC, shouldRefreshQr };
