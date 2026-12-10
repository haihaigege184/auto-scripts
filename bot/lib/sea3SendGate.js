'use strict';
/**
 * sea3SendGate.js — sea3 在岗时的发送闸门决策（纯函数，可独立单测）
 *
 * 背景：sea.js 发送闸门原逻辑 `cm.canSend('main')` 硬编码主通道；
 *   channelManager.canSend() 要求 role==='SEA2_ACTIVE'。当 sea3 接管
 *   （role='SEA3_ACTIVE'）时，main/backup 通道都被拒 → bot 完全哑巴。
 *
 * 本模块把"当前 role 下该用哪个通道发送、闸门是否放行"收敛成纯函数：
 *   - SEA2_ACTIVE / SEA1_ACTIVE：维持现状（主框架，走 canSend('main')）
 *   - SEA3_ACTIVE：走 sea3 旁路（放行，由 adapter 选 sea3 连接发送）
 *
 * 红线：不改 channelManager 现有双通道状态机；不自动回切；读不到 role 一律
 *   fail-closed 按 SEA2 现状处理（不能因为读文件失败就放行 sea3 乱发）。
 */

/** 判断 role 是否为 sea3 在岗（严格等于，fail-closed） */
function isSea3Role(role) {
  return String(role || '').trim() === 'SEA3_ACTIVE';
}

/**
 * 发送闸门决策：返回是否放行 + 实际通道。
 * @param {object} x
 *   - role: string                 当前 role（来自 role 文件）
 *   - canSendMain: boolean         channelManager.canSend('main') 的结果
 *   - sea3Ready: boolean           sea3 旁路是否就绪（适配器有 sea3 在线连接）
 * @returns {{allow:boolean, channel:string, reason:string}}
 */
function decideSend(x) {
  const input = x || {};
  if (isSea3Role(input.role)) {
    // sea3 在岗：只看 sea3 旁路是否就绪（有在线 sea3 WS 连接），不依赖 cm 双通道状态机
    if (input.sea3Ready === true) {
      return { allow: true, channel: 'sea3', reason: 'SEA3_ACTIVE_READY' };
    }
    return { allow: false, channel: 'sea3', reason: 'SEA3_NOT_READY' };
  }
  // 非 sea3：完全维持原逻辑（cm.canSend('main')）
  if (input.canSendMain === true) {
    return { allow: true, channel: 'main', reason: 'MAIN_ACTIVE' };
  }
  return { allow: false, channel: 'main', reason: 'NOT_ACTIVE_CHANNEL' };
}

/**
 * adapter 选连接时用的通道决策。
 * @param {object} x {role: string}
 * @returns {string} 'sea3' | 'main'（backup 由 channelManager 自己表达，这里只处理 sea3 旁路）
 */
function resolveAdapterChannel(x) {
  return isSea3Role((x || {}).role) ? 'sea3' : 'main';
}

module.exports = { isSea3Role, decideSend, resolveAdapterChannel };
