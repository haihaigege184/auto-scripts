'use strict';
/**
 * lib/sea3Arbiter.js — sea3 框架级冗余仲裁（纯函数，无副作用，可独立单测）
 *
 * 设计原则（用户定调 2026-11-21）：
 *  - 现有 main(NapCat主号)/backup(NapCat副号) 都是 NapCat = 账号级冗余，QQ 强更一起挂。
 *  - sea3(Rosmontis 零 hook 异构框架) = 框架级最后防线，**永不参与日常主备互切**。
 *  - 仅当双 NapCat 皆 online=false 且持续 ≥阈值，且 sea3 三层健康全绿，才接管。
 *
 * 本模块**只做判定，不做任何动作**（不启停容器/不改 role/不发消息）。
 * 调用方（watchdog / channelManager）按返回的 action 自行执行，便于单测与灰度。
 *
 * 零依赖。
 */

/** 判定动作枚举 */
const ACTION = Object.freeze({
  HOLD: 'HOLD',               // 保持现状（正常 / 单号掉线走现有互切 / 冷却中）
  TAKEOVER: 'TAKEOVER',       // 切 sea3 上岗
  ALERT: 'ALERT',             // 全员皆亡，告警人工，不切换
});

/** 默认阈值（调用方可覆盖） */
const DEFAULT = Object.freeze({
  doubleDownThresholdMs: 3 * 60 * 1000,  // 双 NapCat 皆亡需持续 ≥3min（比主备 2min 更保守）
  cooldownMs: 10 * 60 * 1000,            // 切换后冷却 10min，防横跳喂风控
});

/**
 * sea3 三层健康综合判定（单层失败即 false，读不到也 false = fail-closed）。
 * @param {object|null} s sea3 状态，形如 {container_running, account_online, bridge_ready, healthy}
 * @returns {boolean}
 */
function isSea3Healthy(s) {
  if (!s || typeof s !== 'object') return false;
  // 若调用方已给综合 healthy 字段，也必须三层全 true 才认（防止误传 healthy:true）
  const c = s.container_running === true;
  const a = s.account_online === true;
  const b = s.bridge_ready === true;
  return c && a && b && s.healthy !== false;
}

/**
 * 核心判定：根据双 NapCat 在线态 + sea3 健康 + 持续时间 + 冷却，决定是否切 sea3。
 *
 * @param {object} input
 *   - mainOnline {boolean|null}   主 NapCat 真实在线（get_status.online）；null=探测不可达
 *   - backupOnline {boolean|null} 副 NapCat 真实在线
 *   - sea3 {object|null}          sea3 三层状态（见 isSea3Healthy）
 *   - doubleDownSince {number}    双 NapCat 首次同时判亡的时间戳(ms)；0=尚未开始计时
 *   - now {number}                当前时间戳(ms)
 *   - lastActionAt {number}       上次切换动作时间戳(ms)；0=从未
 *   - sea3Active {boolean}        当前是否已是 sea3 在岗
 *   - currentChannel {string}     当前活跃通道 'main'|'backup'|'sea3'
 *   - opts {object}               阈值覆盖（doubleDownThresholdMs/cooldownMs）
 * @returns {{action:string, reason:string, shouldMeasure:boolean}}
 *   - shouldMeasure: 是否应开始/继续累计"双亡持续时间"（调用方维护 doubleDownSince）
 */
function decideSea3(input) {
  const x = input || {};
  const now = Number.isFinite(x.now) ? x.now : Date.now();
  const opts = Object.assign({}, DEFAULT, x.opts || {});
  const main = x.mainOnline;
  const backup = x.backupOnline;
  const sea3Ok = isSea3Healthy(x.sea3);
  const active = x.sea3Active === true;
  const inCool = Number.isFinite(x.lastActionAt) && x.lastActionAt > 0 &&
    (now - x.lastActionAt) < opts.cooldownMs;

  // 1) 已是 sea3 在岗：不再重复接管（回切另走人工流程），只做健康监测提示
  if (active) {
    return { action: ACTION.HOLD, reason: 'SEA3_ACTIVE_NOOP', shouldMeasure: false };
  }

  // 2) 任一 NapCat 仍在线（===true）→ 不切 sea3。
  //    单号掉线的场景由现有 main↔backup 仲裁处理，sea3 绝不插手。
  //    注意 null（探测不可达/容器停止）按【掉线】处理，与现有 watchdog arbiterTick 的
  //    "null 按掉线计数"口径一致（10-12 实测修复）；否则容器全停时 sea3 冗余永不触发。
  //    fail-closed 只作用于 sea3 自身健康（见 isSea3Healthy），不作用于 NapCat 掉线判定。
  const mainDown = main !== true;
  const backupDown = backup !== true;
  if (!mainDown || !backupDown) {
    return { action: ACTION.HOLD, reason: 'NOT_BOTH_DOWN', shouldMeasure: false };
  }

  // 3) 双 NapCat 确认掉线 → 开始/继续计时
  const since = Number.isFinite(x.doubleDownSince) && x.doubleDownSince > 0 ? x.doubleDownSince : now;
  const elapsed = now - since;
  const measure = { action: ACTION.HOLD, reason: 'DOUBLE_DOWN_OBSERVING', shouldMeasure: true };

  // 4) 持续时间不够 → 观察
  if (elapsed < opts.doubleDownThresholdMs) return measure;

  // 5) 冷却中 → 观察（不切，防横跳）
  if (inCool) return { action: ACTION.HOLD, reason: 'COOLDOWN', shouldMeasure: true };

  // 6) 双亡够久且不在冷却 → 看 sea3 健康
  if (sea3Ok) {
    return { action: ACTION.TAKEOVER, reason: 'BOTH_NAPCAT_DOWN_SEA3_HEALTHY', shouldMeasure: false };
  }
  return { action: ACTION.ALERT, reason: 'ALL_DOWN_SEA3_UNHEALTHY', shouldMeasure: false };
}

module.exports = { ACTION, DEFAULT, isSea3Healthy, decideSea3 };
