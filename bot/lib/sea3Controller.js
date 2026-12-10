'use strict';
/**
 * sea3Controller.js — sea3 接管控制层（D2/D3，纯函数为主，可独立单测）
 *
 * 定位：D0 sea3Arbiter.decideSea3() 只做「判定动作」，本模块补齐「工程执行层」的纯逻辑：
 *   1) 状态机计时器维护（doubleDownSince / lastActionAt 的推进规则）——纯函数 decideWithTimer
 *   2) 接管/回切命令构造（buildTakeoverCommands / buildRollbackCommands）——纯函数
 *   3) 手动接管前置检查（decideManualTakeover）——纯函数，防日常抢活
 *   4) 自动接管主循环包装（buildSea3Tick 返回一个可执行 tick，依赖注入）
 *
 * 红线（用户定调）：
 *   - 现有 main↔backup 账号级互切逻辑一行不改；本模块只在"双 NapCat 皆亡"空隙里加分支。
 *   - 回切必须人工确认，绝不自动回切（防框架假恢复→横跳喂风控）。
 *   - 一切动作 fail-closed：读不到状态/不满足前置条件 → 不动手。
 *   - 零副作用：本模块不执行任何命令、不写任何文件；执行由调用方（watchdog）按返回的 commands 做。
 */

const { ACTION, decideSea3, isSea3Healthy } = require('./sea3Arbiter.js');
// [TRIADIC+] 框架注册表：切换命令按框架配置生成，新增框架无需改本文件
const registry = require('./frameworkRegistry.js');

/**
 * 带计时器的接管决策（把无状态的 decideSea3 包成有状态推进）。
 *
 * @param {object} x 输入
 *   - mainOnline, backupOnline, sea3, now, opts 同 decideSea3
 *   - prevDoubleDownSince {number} 上一次的双亡起始时间戳(ms)，0=无
 * @returns {{action, reason, shouldMeasure, nextDoubleDownSince}}
 *   - nextDoubleDownSince: 调用方应持久化的新值（开始计时=now，归零=0，沿用=原值）
 */
function decideWithTimer(x) {
  const input = x || {};
  const now = Number.isFinite(input.now) ? input.now : Date.now();
  const bothDown = input.mainOnline !== true && input.backupOnline !== true;
  const prev = Number.isFinite(input.prevDoubleDownSince) && input.prevDoubleDownSince > 0
    ? input.prevDoubleDownSince : 0;

  // 双亡：若还没开始计时则从 now 起；否则沿用；非双亡：归零
  const since = bothDown ? (prev || now) : 0;
  const d = decideSea3(Object.assign({}, input, { now, doubleDownSince: since }));
  return {
    action: d.action,
    reason: d.reason,
    shouldMeasure: d.shouldMeasure,
    nextDoubleDownSince: since,
  };
}

/**
 * 手动接管前置检查（中间页「立即切 sea3」按钮的服务端守卫）。
 * [2026-11-22 用户拍板] 判据放宽：手动切换是人的明确授权，不再要求"双 NapCat 皆亡"。
 *   手动触发即允许（双亡 / 单号在线 / 双在线都可切），只保留两条硬守卫：
 *     - sea3 必须三层健康（不切死号）
 *     - 尚未在岗（防重复接管）
 *   注意：自动接管路径（sea3-guard 走 decideSea3）判据不变，仍是严格双 NapCat 皆亡。
 *
 * @param {object} x {mainOnline, backupOnline, sea3, sea3Active}
 * @returns {{allowed:boolean, reason:string}}
 */
function decideManualTakeover(x) {
  const input = x || {};
  if (input.sea3Active === true) {
    return { allowed: false, reason: 'SEA3_ALREADY_ACTIVE' };
  }
  if (!isSea3Healthy(input.sea3)) {
    return { allowed: false, reason: 'SEA3_UNHEALTHY' };
  }
  // [放宽] mainOnline/backupOnline 不再作为拦截条件（手动=授权）。保留字段兼容旧调用。
  return { allowed: true, reason: 'READY' };
}

/**
 * 手动/自动回切前置检查：仅 sea3 在岗时允许；提示需确认 NapCat 已恢复。
 * 注意：本函数只做"是否允许发起"，真正的"人工确认"由前端二次确认按钮负责。
 */
function decideRollback(x) {
  const input = x || {};
  if (input.sea3Active !== true) return { allowed: false, reason: 'SEA3_NOT_ACTIVE' };
  if (input.napcatRecovered !== true) return { allowed: false, reason: 'NAP_CAT_NOT_RECOVERED' };
  return { allowed: true, reason: 'READY' };
}

/**
 * 接管命令构造（纯函数）：返回 argv 数组列表。
 *
 * sea3 上岗的工程动作（框架级冗余，独立号，不动主副号登录态）：
 *   1) 写 role=SEA3_ACTIVE（bot 侧发送闸门据此放行 sea3 通道）
 *   2) 确保 sea3 容器运行（docker start，幂等；容器在跑时 start 返回非零也视为 OK）
 *
 * 注：真正的反向 WS 连入 bot 是 sea3 侧配置（D2 接入窗口一次性配好），
 *     这里只做"角色切换 + 容器在线"，不重复配 WS。
 */
/**
 * [TRIADIC+] 进程级互斥辅助：生成"确保某 pm2 服务处于目标态"的命令（幂等）。
 *   - want='online'：先查 pm2 jlist，已 online 则不动（避免 restart 抖动），否则 pm2 start。
 *   - want='stopped'：pm2 stop（对已停进程是 no-op，安全）。
 * 用 sh -c 内联 python3 解析 pm2 jlist，避免依赖 jq。
 */
function pm2EnsureCmd(service, want, ecosystem) {
  if (want === 'stopped') {
    return ['sh', '-c', "pm2 stop " + service + " >/dev/null 2>&1 || true"];
  }
  // 用单引号包 python -c 脚本（内层 python 字符串用双引号），彻底避免 sh -c 双引号嵌套展开。
  const pyOnline = "import sys,json; a=json.load(sys.stdin); print(1 if any(x.get(\"name\")==\"" + service + "\" and x.get(\"pm2_env\",{}).get(\"status\")==\"online\" for x in a) else 0)";
  const pyExists = "import sys,json; a=json.load(sys.stdin); print(1 if any(x.get(\"name\")==\"" + service + "\" for x in a) else 0)";
  const onlineCmd = "pm2 jlist 2>/dev/null | python3 -c '" + pyOnline + "' 2>/dev/null";
  if (ecosystem) {
    // [TRIADIC+] app 可能从未注册到 pm2（首次切换按名字 start 会静默失败）：
    //   不存在 → 用 ecosystem 启动注册；存在但未 online → 按名字 start。
    const existsCmd = "pm2 jlist 2>/dev/null | python3 -c '" + pyExists + "' 2>/dev/null";
    return ['sh', '-c',
      "EX=$(" + existsCmd + "); ON=$(" + onlineCmd + "); "
      + "if [ \"$EX\" != \"1\" ]; then pm2 start " + ecosystem + " >/dev/null 2>&1 || true; "
      + "elif [ \"$ON\" != \"1\" ]; then pm2 start " + service + " >/dev/null 2>&1 || true; fi"];
  }
  return ['sh', '-c', "ON=$(" + onlineCmd + "); [ \"$ON\" = \"1\" ] || pm2 start " + service + " >/dev/null 2>&1 || true"];
}

/**
 * [TRIADIC+] 通用框架切换命令（注册表驱动，三态互斥可扩展到 N 态）。
 *   顺序：停掉除目标外所有框架 → 拉目标所需容器 → 起目标框架 → 最后写 role。
 *   写 role 放最后：进程先就位再标记在岗，防"空壳在岗"（角色说切了、实际没人收发）。
 * @param {string} targetRole 目标框架角色（SEA1_ACTIVE / SEA2_ACTIVE / SEA3_ACTIVE / 未来 SEA4...）
 */
function buildSwitchCommands(targetRole, x) {
  const input = x || {};
  const roleFile = input.roleFile || '/root/sea2/run/framework.role';
  const target = registry.get(targetRole);
  const cmds = [];
  for (const f of registry.others(targetRole)) {
    cmds.push(pm2EnsureCmd(f.service, 'stopped'));
  }
  if (target.dockerStart) cmds.push(['docker', 'start', target.dockerStart]);
  cmds.push(pm2EnsureCmd(target.service, 'online', target.ecosystem));
  cmds.push(['sh', '-c', "printf '%s' '" + targetRole + "' > " + JSON.stringify(roleFile)]);
  return cmds;
}

/** 向后兼容薄封装：切 sea3（既有调用点不变） */
function buildTakeoverCommands(x) { return buildSwitchCommands('SEA3_ACTIVE', x); }

/** 向后兼容薄封装：回切 NapCat 主框架 */
function buildRollbackCommands(x) { return buildSwitchCommands('SEA2_ACTIVE', x); }

/** 切副框架（watchdog to_sea1 / 手动切换复用） */
function buildToSea1Commands(x) { return buildSwitchCommands('SEA1_ACTIVE', x); }

/**
 * 构造 watchdog 可调用的 sea3 tick（依赖注入，便于事故回放单测）。
 * 返回 async () => { action, reason, commands, ... }；不写文件、不执行命令，只决策。
 *
 * @param {object} deps
 *   - readState(): object|null      读 sea3 状态文件（含容器/账号/桥接三层 + doubleDownSince/lastActionAt）
 *   - readNapcat(): {main,backup}   读双 NapCat online
 *   - now(): number                 当前时间戳
 *   - opts                          阈值覆盖
 */
function buildSea3Tick(deps) {
  const d = deps || {};
  const readState = d.readState || (() => null);
  const readNapcat = d.readNapcat || (() => ({ main: null, backup: null }));
  const nowFn = d.now || (() => Date.now());
  const opts = d.opts || {};

  return function sea3Tick() {
    const raw = readState() || {};
    const nap = readNapcat() || {};
    const now = nowFn();
    const sea3 = {
      container_running: raw.container_running === true,
      account_online: raw.account_online === true,
      bridge_ready: raw.bridge_ready === true,
      healthy: raw.healthy === true,
    };
    const active = raw.active === true || raw.role === 'SEA3_ACTIVE';
    const lastActionAt = Number.isFinite(raw.lastActionAt) ? raw.lastActionAt : 0;

    // 已在岗：只回报，不动作（回切走人工）
    if (active) {
      return { action: ACTION.HOLD, reason: 'SEA3_ACTIVE_NOOP', commands: [], shouldMeasure: false, raw };
    }

    const dec = decideWithTimer({
      mainOnline: nap.main, backupOnline: nap.backup, sea3,
      now, prevDoubleDownSince: raw.doubleDownSince || 0,
      lastActionAt, opts,
    });

    let commands = [];
    if (dec.action === ACTION.TAKEOVER) {
      commands = buildTakeoverCommands({ container: raw.container, roleFile: raw.roleFile });
    }
    return Object.assign({}, dec, { commands, raw });
  };
}

module.exports = {
  ACTION, decideWithTimer, decideManualTakeover, decideRollback,
  buildTakeoverCommands, buildRollbackCommands, buildToSea1Commands, buildSwitchCommands, pm2EnsureCmd, buildSea3Tick,
};
