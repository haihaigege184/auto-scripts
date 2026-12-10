'use strict';
/**
 * sea3-guard.js — sea3 框架级接管守护进程（D3，独立于 watchdog 常驻）
 *
 * 为什么不改 watchdog：红线要求"现有 main↔backup 仲裁一行不改"。
 * 本进程完全正交：只读 sea3-probe 写的状态文件 + 双 NapCat 的 get_status.online，
 * 用 sea3Controller.buildSea3Tick() 决策，仅在"双 NapCat 皆亡 ≥3min + sea3 健康"时执行接管。
 *
 * 执行动作（全部可注入 mock 单测）：
 *   - 接管：buildTakeoverCommands()（docker start sea3 + 写 role=SEA3_ACTIVE）
 *   - 记 lastActionAt / doubleDownSince 回状态文件（供冷却与计时）
 *   - ★SEA3 结构化日志
 * 绝不自动回切（回切走中间页人工确认）。
 */

const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { ACTION } = require('./sea3Arbiter.js');
const ctrl = require('./sea3Controller.js');

const CFG = {
  stateFile: process.env.SEA3_STATE_FILE || '/root/sea2/run/sea3-state.json',
  mainUrl: (process.env.MAIN_NAPCAT_URL || 'http://127.0.0.1:4000').replace(/\/+$/, ''),
  backupUrl: (process.env.BACKUP_NAPCAT_URL || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
  // [FIX 2026-11-22] 主号/副号 token 不同（主号 NAPCAT_HTTP_TOKEN、副号 SEA2_BACKUP_NAPCAT_TOKEN），
  // 旧实现用单一占位符 token 读两个号→都读成"不可达=掉线"→3min 后误切 sea3（切到哑巴框架=生产事故）。
  // 现在分别读取；且去掉占位符默认值——读不到就是空 token，readNapcat 会因无有效凭据 fail-closed。
  mainToken: process.env.SEA3_MAIN_TOKEN || process.env.NAPCAT_HTTP_TOKEN || process.env.MAIN_BACKUP_NAPCAT_TOKEN || '',
  backupToken: process.env.SEA3_BACKUP_TOKEN || process.env.SEA2_BACKUP_NAPCAT_TOKEN || process.env.MAIN_BACKUP_NAPCAT_TOKEN || '',
  container: process.env.SEA3_CONTAINER || 'sea3-rosmontis',
  roleFile: process.env.SEA2_ROLE_FILE || '/root/sea2/run/framework.role',
  intervalMs: parseInt(process.env.SEA3_GUARD_INTERVAL_MS || '15000', 10) || 15000,
  enabled: (process.env.SEA3_AUTO_TAKEOVER || '1') !== '0',
  doubleDownMs: parseInt(process.env.SEA3_DOUBLE_DOWN_MS || String(3 * 60 * 1000), 10) || (3 * 60 * 1000),
  cooldownMs: parseInt(process.env.SEA3_COOLDOWN_MS || String(10 * 60 * 1000), 10) || (10 * 60 * 1000),
};

function log(msg, level) {
  const t = new Date().toISOString().replace('T', ' ').substring(0, 19);
  console.log('[' + t + '] [' + (level || 'INFO') + '] [sea3-guard] ' + msg);
}

/** 读 sea3 状态文件（含探测层写的三层健康 + 本进程写的计时字段） */
function readState(deps) {
  const fsMod = (deps && deps.fs) || fs;
  const file = (deps && deps.stateFile) || CFG.stateFile;
  try {
    const o = JSON.parse(fsMod.readFileSync(file, 'utf8'));
    return (o && typeof o === 'object') ? o : null;
  } catch (e) { return null; }
}

/** 原子写回状态文件（只更新计时字段，保留探测层字段） */
function writeTiming(deps, patch) {
  const fsMod = (deps && deps.fs) || fs;
  const file = (deps && deps.stateFile) || CFG.stateFile;
  try {
    const cur = readState(deps) || {};
    const next = Object.assign({}, cur, patch, { last_check_ts: Date.now() });
    const tmp = file + '.tmp';
    fsMod.writeFileSync(tmp, JSON.stringify(next));
    fsMod.renameSync(tmp, file);
    return true;
  } catch (e) { return false; }
}

/** 查单个 NapCat online（null=不可达按掉线） */
function fetchOnline(url, token, deps) {
  const request = (deps && deps.httpRequest) || ((opts, cb) => {
    const req = require('http').request(opts, (res) => {
      const chunks = []; res.on('data', c => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', cb); req.setTimeout(5000, () => req.destroy(new Error('timeout'))); req.end();
  });
  return new Promise((resolve) => {
    request({ host: url.replace(/^https?:\/\//, '').split(':')[0],
      port: parseInt((url.match(/:(\d+)/) || [])[1] || '80', 10),
      path: '/get_status', method: 'GET',
      headers: { Authorization: 'Bearer ' + token }, timeout: 5000 },
    (err, body) => {
      if (err) return resolve(null);
      try {
        const j = JSON.parse(body);
        const d = (j && j.data) || {};
        resolve(typeof d.online === 'boolean' ? d.online : null);
      } catch (e) { resolve(null); }
    });
  });
}

/** 执行 argv 列表（可注入） */
function runCommands(cmds, deps) {
  const exec = (deps && deps.execFile) || cp.execFile;
  return cmds.reduce(async (prev, argv) => {
    await prev;
    return new Promise((resolve) => {
      if (!argv || !argv.length) return resolve();
      exec(argv[0], argv.slice(1), { timeout: 30000 }, () => resolve());
    });
  }, Promise.resolve());
}

/**
 * [安全护栏纯函数] 凭据缺失且非注入测试时，是否应阻断巡检（防误切哑巴 sea3）。
 * @param {object} deps guardOnce 的依赖对象；有 readNapcat 说明是注入测试 → 不阻断
 * @param {object} cfg 配置对象（含 mainToken/backupToken）
 */
function shouldBlockForMissingCredential(deps, cfg) {
  const d = deps || {};
  const c = cfg || {};
  // 注入了 readNapcat 的调用（单测事故回放）跳过护栏
  if (typeof d.readNapcat === 'function') return false;
  return !c.mainToken || !c.backupToken;
}

/**
 * 单次巡检（纯决策 + 副作用执行分离，依赖注入便于事故回放单测）。
 * @returns {Promise<object>} 决策结果
 */
async function guardOnce(deps) {
  const d = deps || {};
  const state = (d.readState || (() => readState(d)))();
  const nap = d.readNapcat
    ? d.readNapcat()
    : { main: await fetchOnline(CFG.mainUrl, CFG.mainToken, d), backup: await fetchOnline(CFG.backupUrl, CFG.backupToken, d) };
  // [安全护栏] 凭据缺失时，两个号都会因无 token 读成 null（=掉线）。若据此触发双亡切换，
  // 就是把"我们读不到"误判成"号真的死了"→误切哑巴 sea3。此时 fail-closed：不动手、只告警。
  // 用注入的 d.readNapcat（单测）时跳过此护栏，便于事故回放。
  if (shouldBlockForMissingCredential(d, CFG)) {
    log('★SEA3 告警：NapCat 凭据未配置(mainToken/backupToken)，拒绝判双亡以免误切（请配置 SEA3_MAIN_TOKEN/SEA3_BACKUP_TOKEN）', 'ERROR');
    return { action: ACTION.HOLD, reason: 'NAPCAT_CREDENTIAL_MISSING', commands: [], raw: state };
  }
  const now = d.now ? d.now() : Date.now();

  const tick = ctrl.buildSea3Tick({
    readState: () => state,
    readNapcat: () => nap,
    now: () => now,
    opts: { doubleDownThresholdMs: CFG.doubleDownMs, cooldownMs: CFG.cooldownMs },
  });
  const r = tick();

  const patch = {};
  if (r.nextDoubleDownSince !== undefined) patch.doubleDownSince = r.nextDoubleDownSince;
  if (d.writeState) d.writeState(patch); else writeTiming(d, patch);

  if (r.action === ACTION.TAKEOVER) {
    const cmds = ctrl.buildTakeoverCommands({ container: CFG.container, roleFile: CFG.roleFile });
    if (d.runCommands) await d.runCommands(cmds); else await runCommands(cmds);
    // [FIX 2026-11-23] 自动接管必须同步 state 的 active/role，否则出现
    // role=SEA3_ACTIVE 但 state.active=false 的半接管卡死：中间页 tier 仍 L1，
    // 回切端点按 state 判 SEA3_NOT_ACTIVE 拒绝，系统再也回不来。
    // 与 qr-server 手动 takeover 端点写全字段保持一致（writeTiming 会保留其他探测字段）。
    if (d.writeState) d.writeState({ active: true, role: 'SEA3_ACTIVE', lastActionAt: now, doubleDownSince: 0 });
    else writeTiming(d, { active: true, role: 'SEA3_ACTIVE', lastActionAt: now, doubleDownSince: 0 });
    log('★SEA3 自动接管执行：' + r.reason + '（双 NapCat 皆亡 ≥' + Math.round(CFG.doubleDownMs / 60000) + 'min，sea3 健康）', 'WARN');
  } else if (r.action === ACTION.ALERT) {
    log('★SEA3 告警：双 NapCat 皆亡但 sea3 不健康，只告警不切（' + r.reason + '）', 'ERROR');
  }
  return r;
}

/** 常驻主循环 */
async function main() {
  log('sea3-guard 启动：auto=' + CFG.enabled + ' interval=' + CFG.intervalMs
    + 'ms doubleDown=' + Math.round(CFG.doubleDownMs / 60000) + 'min cooldown=' + Math.round(CFG.cooldownMs / 60000) + 'min');
  if (!CFG.enabled) { log('SEA3_AUTO_TAKEOVER=0，自动接管已禁用（手动切换仍可用）', 'WARN'); return; }
  const loop = async () => {
    try { await guardOnce(); } catch (e) { log('巡检异常: ' + (e && e.message || e), 'ERROR'); }
  };
  setInterval(loop, CFG.intervalMs);
  loop();
}

if (require.main === module) main();

module.exports = { CFG, readState, writeTiming, fetchOnline, runCommands, shouldBlockForMissingCredential, guardOnce, main };
