'use strict';
/**
 * sea3-probe.js —— sea3 三层健康探测 + 原子写状态文件（D1 状态采集生产者）
 *
 * 职责（只读探测，绝不启停任何东西、绝不改 role、绝不切流量）：
 *   容器层：docker inspect -f '{{.State.Running}}' sea3-rosmontis === true
 *   账号层：POST /get_status → data.online === true（不用 get_login_info，重启初期 user_id=0 不可信）
 *   桥接层：data.bridge.capabilities.notes.sessionInitialized === true
 *          且 data.bridge.renderer_health.crashes 无持续增长
 * 三层全绿才 healthy=true；任何一层读不到 → fail-closed（healthy=false）。
 *
 * 输出：原子写 /root/sea2/run/sea3-state.json，供中间页 qr-server 读取展示。
 * D3 阶段 watchdog 会复用本模块（require getSea3Health）做自动接管判据，探测口径唯一。
 *
 * 常量全部 env 可覆盖，便于隔离验证。
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const cp = require('child_process');

const CFG = {
  container: process.env.SEA3_CONTAINER || 'sea3-rosmontis',
  host: process.env.SEA3_HOST || '127.0.0.1',
  port: parseInt(process.env.SEA3_PORT || '23000', 10),
  token: process.env.SEA3_TOKEN || 'sea3verify-token-20261121',
  selfId: process.env.SEA3_SELF_ID || '3878916785',
  stateFile: process.env.SEA3_STATE_FILE || '/root/sea2/run/sea3-state.json',
  intervalMs: parseInt(process.env.SEA3_PROBE_INTERVAL_MS || '15000', 10) || 15000,
  timeoutMs: parseInt(process.env.SEA3_PROBE_TIMEOUT_MS || '6000', 10) || 6000,
};

/** docker 容器是否运行（只读 inspect） */
function containerRunning(deps) {
  const exec = (deps && deps.execFile) || cp.execFile;
  return new Promise((resolve) => {
    exec('docker', ['inspect', '-f', '{{.State.Running}}', CFG.container], { timeout: 5000 }, (err, stdout) => {
      if (err) return resolve(false);
      resolve(String(stdout || '').trim() === 'true');
    });
  });
}

/** POST get_status，返回解析后的 data 对象；读不到返回 null */
function fetchStatus(deps) {
  const request = (deps && deps.httpRequest) || http.request;
  return new Promise((resolve) => {
    const body = JSON.stringify({});
    const req = request({
      host: CFG.host, port: CFG.port, path: '/get_status', method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + CFG.token,
        'Content-Length': Buffer.byteLength(body) },
      timeout: CFG.timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (e) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.write(body);
    req.end();
  });
}

/**
 * 从 get_status 响应提取三层健康（纯函数，可单测）。
 * @param {object|null} j get_status 完整响应
 * @returns {{account_online:boolean, bridge_ready:boolean, note:string}}
 */
function interpretStatus(j) {
  if (!j || typeof j !== 'object') {
    return { account_online: false, bridge_ready: false, note: 'sea3 接口不可达' };
  }
  const d = (j && j.data) || {};
  const accountOnline = d.online === true;
  const bridge = d.bridge || {};
  const cap = bridge.capabilities || {};
  const notes = cap.notes || {};
  const sessionInit = notes.sessionInitialized === true;
  const rh = bridge.renderer_health || {};
  const crashes = Number.isFinite(rh.crashes) ? rh.crashes : null;
  const bridgeReady = sessionInit && !(crashes && crashes > 0);
  let note;
  if (!accountOnline) note = 'sea3 账号掉线（get_status.online=false）';
  else if (!sessionInit) note = 'sea3 桥接会话未初始化';
  else if (crashes && crashes > 0) note = 'sea3 渲染层崩溃 ' + crashes + ' 次';
  else note = 'sea3 三层健康';
  return { account_online: accountOnline, bridge_ready: bridgeReady, note };
}

/** 执行一次探测，返回完整状态对象（含容器层 + 账号层 + 桥接层） */
async function probeOnce(deps) {
  const cRun = await containerRunning(deps);
  const j = cRun ? await fetchStatus(deps) : null;
  const interp = interpretStatus(j);
  // 容器没跑时即便（不可能）拿到响应也判账号/桥接 false
  const accountOnline = cRun && interp.account_online;
  const bridgeReady = cRun && interp.bridge_ready;
  const healthy = cRun && accountOnline && bridgeReady;
  return {
    configured: true,
    container_running: cRun,
    account_online: accountOnline,
    bridge_ready: bridgeReady,
    healthy,
    active: false,              // D1 恒 false；D2/D3 由接管逻辑改写 active 字段
    auto_takeover: true,
    self_id: CFG.selfId,
    last_check_ts: Date.now(),
    note: cRun ? interp.note : 'sea3 容器未运行',
  };
}

/**
 * 原子写状态文件。
 * [2026-11-22 FIX] 探测层与控制层字段分离：probe 每 15s 调用本函数，
 * 旧实现用 probeOnce() 的 active:false 覆盖整个文件，把手动/自动接管写入的
 * active/role/lastActionAt/doubleDownSince 全抹掉 → 系统卡在 role=SEA3_ACTIVE
 * 但状态 active=false 的死状态 → 回切被 SEA3_NOT_ACTIVE 拒绝、永远回不来。
 * 修法：写之前读现有文件，只保留控制层字段（探测层字段一律用本次新值）。
 */
const CONTROL_FIELDS = ['active', 'role', 'auto_takeover', 'lastActionAt', 'doubleDownSince'];
function writeState(state, deps) {
  const fsMod = (deps && deps.fs) || fs;
  const file = (deps && deps.file) || CFG.stateFile;
  const dir = path.dirname(file);
  try { if (!fsMod.existsSync(dir)) fsMod.mkdirSync(dir, { recursive: true }); } catch (e) {}
  let prev = {};
  try { prev = JSON.parse(fsMod.readFileSync(file, 'utf8')) || {}; } catch (e) {}
  const merged = Object.assign({}, state);
  for (const k of CONTROL_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(prev, k)) merged[k] = prev[k];
  }
  const tmp = file + '.tmp';
  fsMod.writeFileSync(tmp, JSON.stringify(merged));
  fsMod.renameSync(tmp, file);
  return merged;
}

/** 常驻主循环 */
async function main() {
  console.log('[sea3-probe] 启动：container=' + CFG.container + ' port=' + CFG.port
    + ' interval=' + CFG.intervalMs + 'ms stateFile=' + CFG.stateFile);
  const tick = async () => {
    try {
      const st = await probeOnce();
      writeState(st);
      console.log('[sea3-probe] ' + new Date().toISOString()
        + ' healthy=' + st.healthy + ' container=' + st.container_running
        + ' account=' + st.account_online + ' bridge=' + st.bridge_ready + ' note=' + st.note);
    } catch (e) {
      console.error('[sea3-probe] 探测异常: ' + (e && e.message || e));
    }
  };
  await tick();
  setInterval(tick, CFG.intervalMs);
}

if (require.main === module) {
  main();
}

module.exports = { CFG, containerRunning, fetchStatus, interpretStatus, probeOnce, writeState };
