'use strict';
/**
 * lib/sea3State.js — sea3 状态读取与展示适配（D1 只读卡片用，无副作用，可独立单测）
 *
 * 设计原则：
 *  - D1 阶段只做「读状态 + 生成展示字段」，绝不接任何切换动作。
 *  - 状态源：优先读 watchdog 写的 /root/sea2/run/sea3-state.json（D3 会写）；
 *    文件不存在时返回「未部署/待探测」的 fail-closed 默认值，绝不伪造在线。
 *  - 展示层把内部三层健康映射成 D0 isSea3Healthy 要的结构 + 前端 tier_active。
 *  - 零依赖（只用 fs/path，且 fs 通过参数注入便于单测）。
 */

const DEFAULT_STATE_FILE = '/root/sea2/run/sea3-state.json';

/** fail-closed 默认状态：未部署、全不健康、无通道 */
function unavailableState(note) {
  return {
    configured: false,
    container_running: false,
    account_online: false,
    bridge_ready: false,
    active: false,
    auto_takeover: true,
    healthy: false,
    self_id: null,
    last_check_ts: null,
    note: note || '未部署 / 状态未采集',
  };
}

/**
 * 从状态文件读取原始 sea3 探测结果（同步，轻量，供 /api/status 每次调用）。
 * @param {object} deps 依赖注入 { fs, file }
 * @returns {object} 原始状态对象；读不到返回 null
 */
function readRawState(deps) {
  const fs = (deps && deps.fs) || require('fs');
  const file = (deps && deps.file) || DEFAULT_STATE_FILE;
  try {
    if (!fs.existsSync(file)) return null;
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) return null;
    const obj = JSON.parse(raw);
    return (obj && typeof obj === 'object') ? obj : null;
  } catch (e) {
    return null;
  }
}

/**
 * 把原始状态（watchdog 写）适配成 /api/status 的 sea3 展示对象 + tier_active。
 * 严格 fail-closed：字段缺失/读不到 → 全 false，note 说明原因。
 *
 * @param {object|null} raw readRawState() 的结果
 * @returns {{sea3: object, tier_active: string}}
 */
function toStatusFields(raw) {
  if (!raw) return { sea3: unavailableState(), tier_active: 'L1' };

  const configured = raw.configured === true;
  const containerRunning = raw.container_running === true;
  const accountOnline = raw.account_online === true;
  const bridgeReady = raw.bridge_ready === true;
  // 三层全绿才算健康（与 D0 isSea3Healthy 同口径）
  const healthy = configured && containerRunning && accountOnline && bridgeReady && raw.healthy !== false;
  const active = raw.active === true;

  let tier = 'L1';
  if (active) tier = 'L3';
  else if (raw.current_channel === 'backup' || raw.role === 'SEA1_ACTIVE') tier = 'L2';

  const note = raw.note || (healthy
    ? (active ? '已接管（框架级冗余上岗）' : '三层健康 · 待命')
    : (!configured ? '未部署 sea3' : '健康检查未通过（fail-closed）'));

  return {
    sea3: {
      configured,
      container_running: containerRunning,
      account_online: accountOnline,
      bridge_ready: bridgeReady,
      active,
      auto_takeover: raw.auto_takeover !== false, // 默认开，显式 false 才关
      healthy,
      self_id: raw.self_id ? String(raw.self_id) : null,
      last_check_ts: Number.isFinite(raw.last_check_ts) ? raw.last_check_ts : null,
      note,
    },
    tier_active: tier,
  };
}

/** 一次性读取并适配（qr-server 直接调用这个） */
function getSea3Status(deps) {
  return toStatusFields(readRawState(deps));
}

module.exports = {
  DEFAULT_STATE_FILE,
  unavailableState,
  readRawState,
  toStatusFields,
  getSea3Status,
};
