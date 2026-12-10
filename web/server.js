'use strict';
/**
 * seapro 管理后台 —— 零依赖原生 Node HTTP
 *
 * 类目：总览 / 适配器 / 插件 / 市场 / 系统
 * 职责：可视化配置 + 插件装/卸 + git 备份同步 + 状态总览
 *
 * 安全：默认监听 0.0.0.0:13032，但所有 /api/* 必须带 x-admin-token（env ADMIN_TOKEN）。
 *      静态页可匿名打开（只有登录后才调 API）。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');
const zlib = require('zlib');
const { URL } = require('url');
// [2026-12-02] 统一日志系统（与bot共用同一个logger库）
let _appLogger = null;
try { _appLogger = require(path.join(__dirname, '..', 'bot', 'lib', 'appLogger.js')); } catch (e) {}

const ROOT = path.resolve(__dirname, '..');            // /root/seapro
const BOT = path.join(ROOT, 'bot');
const PLUGINS = path.join(BOT, 'plugins');
const DATA = path.join(ROOT, 'data');
const MARKET = path.join(DATA, 'market');
const REMOVED = path.join(DATA, 'plugins-removed');
const PUB = path.join(__dirname, 'public');
const PORT = parseInt(process.env.ADMIN_PORT || '13032', 10);
const TOKEN = (process.env.ADMIN_TOKEN || '').trim();

for (const d of [DATA, MARKET, REMOVED, PUB]) { try { fs.mkdirSync(d, { recursive: true }); } catch (e) {} }

// ---------------- 工具 ----------------
// [DUTY-ANNOUNCE-DIRECT] Web切岗后立即由web进程发播报（绕开bot进程间时序）。
// 在岗账号 endpoint 优先取 accounts.json，缺省走 ros-qq 默认 23002/token。
function _dutyEndpoint(account) {
  const accs = readJson(path.join(DATA, 'accounts.json'), {});
  const list = Array.isArray(accs.accounts) ? accs.accounts : [];
  const acc = list.find((a) => a && String(a.account) === String(account)) || {};
  const ep = String((acc.endpoint || '').trim()).replace(/\/+$/, '');
  let host = '127.0.0.1', port = 23002;
  const m = /^https?:\/\/([^:\/]+)(?::(\d+))?/.exec(ep);
  if (m) { host = m[1]; if (m[2]) port = Number(m[2]); }
  let token = String((acc.apiToken || '').trim());
  if (!token) token = 'seapro-test-token-20261124';
  return { host, port, token };
}
// [PREHEAT-TRUE 方案A] 切岗通知兼作真预热：群播报走 /send_group_msg（实测能把后续 /send_msg
// 从冷4.7s降到0.52s），不再每60s刷群。timeout 20s 覆盖最冷账号，确保预热真正打出去。
function announceDutyChange(account) {
  // [AIO-ORDER-FIX 2026-12-04] 协议端 AIO 是单活动会话；旧版对"群+管理员私聊"并发发送，
  // 互相抢占 AIO 锁，实测切岗后用户发群指令要排队 8~15s（首条慢的真相，非冷启动）。
  // 改为：串行发送、管理员私聊在前、群播报在最后 → AIO 最终停在群会话，用户群指令即热；
  // 且短超时(6s)避免单条卡死长期占用。消息内容不变。
  try {
    const cfg = readJson(BOT_CONFIG_FILE(), {});
    const groups = (Array.isArray(cfg.notify_groups) ? cfg.notify_groups : []).map(String);
    const admin = cfg.superAdmin ? String(cfg.superAdmin) : '';
    const targets = [];
    // [AIO-ONLYGROUP] 只发群播报：管理员私聊会多一次 peer 切换(+5s)且占用期间用户指令排队；
    // 管理员(superAdmin)本就在推送群内，群播报可见。如确需私聊，设 SEAPRO_ANNOUNCE_PRIV=1。
    if (admin && String(process.env.SEAPRO_ANNOUNCE_PRIV || '') === '1') targets.push({ id: admin, group: false });
    for (const g of groups) targets.push({ id: g, group: true });
    if (!targets.length) return;
    const ep = _dutyEndpoint(account);
    const msg = '\u{1F514} 已换岗，现在由我提供服务\n\u00B7 在岗：' + account +
      '\n\u00B7 时间：' + new Date().toLocaleString('zh-CN', { hour12: false }) +
      '\n\u00B7 触发：控制台切换';
    function sendOne(t) {
      return new Promise((resolve) => {
        try {
          const params = t.group ? { group_id: Number(t.id), message: msg } : { user_id: Number(t.id), message: msg };
          const body = Buffer.from(JSON.stringify(params), 'utf8');
          const req = http.request({
            host: ep.host, port: ep.port, path: (t.group ? '/send_group_msg' : '/send_msg'), method: 'POST', timeout: 12000,
            headers: { 'Content-Type': 'application/json', 'Content-Length': body.length, 'Authorization': 'Bearer ' + ep.token }
          }, (r) => {
            let b = ''; r.on('data', (c) => b += c); r.on('end', () => {
              try { const j = JSON.parse(b); console.log('[WebAnnounce] ' + t.id + ' => ' + (j.retcode === 0 ? 'OK' : ('retcode=' + j.retcode))); }
              catch (e) { console.log('[WebAnnounce] ' + t.id + ' => 非JSON响应'); }
              resolve();
            });
          });
          req.on('error', (e) => { console.log('[WebAnnounce] ' + t.id + ' 失败: ' + e.message); resolve(); });
          req.on('timeout', () => { console.log('[WebAnnounce] ' + t.id + ' 超时'); try { req.destroy(); } catch (e) {} resolve(); });
          req.write(body); req.end();
        } catch (e) { console.log('[WebAnnounce] ' + t.id + ' 异常: ' + (e && e.message)); resolve(); }
      });
    }
    // [ANNOUNCE-DELAY 2026-12-04] 延迟8s再播报：切岗瞬间先让用户在岗可用，避免播报冷启动(约5-12s)
    // 占用协议端导致用户第一条指令排队。8s后用户首条一般已处理完，播报再后台补发。
    const _delay = Number(process.env.SEAPRO_ANNOUNCE_DELAY_MS || 8000);
    const _t0 = setTimeout(() => {
      let chain = Promise.resolve();
      for (const t of targets) { chain = chain.then(() => sendOne(t)); }
      chain.catch(() => {});
    }, Math.max(0, _delay));
    if (_t0.unref) _t0.unref();
  } catch (e) { console.log('[WebAnnounce] 异常: ' + (e && e.message)); }
}

function readJson(p, dflt) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return dflt; } }
function writeJson(p, o) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(o, null, 2));
  fs.renameSync(tmp, p);
}
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  // 性能：JSON > 1KB 且客户端支持 gzip 时压缩（市场/插件列表等大响应在弱网下明显提速）
  const ae = String((res.req && res.req.headers['accept-encoding']) || '');
  if (body.length > 1024 && /\bgzip\b/i.test(ae)) {
    try {
      const gz = zlib.gzipSync(Buffer.from(body, 'utf8'));
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Encoding': 'gzip', 'Content-Length': gz.length, 'Vary': 'Accept-Encoding' });
      return res.end(gz);
    } catch (e) { /* 压缩失败回退明文 */ }
  }
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function safeName(n) { return typeof n === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(n); }
function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
function sh(cmd, timeout) {
  return new Promise((resolve) => {
    cp.exec(cmd, { timeout: timeout || 20000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim(), code: err ? (err.code || 1) : 0 });
    });
  });
}
function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 2 * 1024 * 1024) req.destroy(); });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { resolve({}); } });
  });
}

// ---------------- 账号连接端点 + 真实在线判定（模块级）----------------
// 背景（2026-11-29 生产实测）：Rosmontis 已登录时 get_login_info.user_id 会返回 0、
// bot 的 selfIds 也可能为空（容器重登后 ws 生命周期未重报），但 get_status.online 始终准确。
// 因此账号"在线"必须以账号所连客户端的 get_status.online 为准，不能只看 bot selfIds。
// 每个接入账号可填自己的反代地址(endpoint)+token；未填则用适配器预制默认值。
const ADAPTER_DEFAULTS = {
  'ros-qq': { url: 'http://127.0.0.1:23002', token: 'seapro-test-token-20261124', label: '测试容器(Rosmontis)' },
  'ncqq':   { url: 'http://127.0.0.1:23002', token: 'seapro-test-token-20261124', label: '测试容器(Rosmontis)' },
  'sea3':   { url: 'http://127.0.0.1:23000', token: 'sea3verify-token-20261121', label: '生产容器(sea3)' },
};
// 账号 → {url, token}：账号自定义优先，否则按适配器前缀取预制默认。
function accountEndpoint(a) {
  const adp = String(a.adapter || '');
  const def = ADAPTER_DEFAULTS[adp] || (adp.indexOf('sea3') === 0 ? ADAPTER_DEFAULTS.sea3 : null) || {};
  const url = String(a.endpoint || '').trim().replace(/\/+$/, '') || def.url || '';
  const token = String(a.apiToken || '').trim() || def.token || '';
  return { url, token, source: a.endpoint ? 'custom' : (def.url ? 'preset' : 'none') };
}
// 探测单个账号端点真实在线（带 2s 缓存，按 url 去重并发）
let _epOnlineCache = { at: 0, map: {} };
let _epOnlineInflight = null;   // 并发去重：多个请求同时到来时共用同一个探测，避免 5s 请求堆积
async function endpointOnlineMap(accounts, force) {
  const now = Date.now();
  if (!force && now - _epOnlineCache.at < 8000 && _epOnlineCache.ready) return _epOnlineCache.map;
  if (!force && _epOnlineInflight) return _epOnlineInflight;
  const byUrl = {};
  for (const a of (accounts || [])) {
    const ep = accountEndpoint(a);
    if (ep.url) byUrl[ep.url] = ep.token;
  }
  const run = (async () => {
    const jobs = await Promise.all(Object.keys(byUrl).map(async (url) => {
      try {
        const r = await sh('curl -s -m 3 -X POST ' + url + '/get_status -H "Authorization: Bearer ' + byUrl[url] +
          '" -H "Content-Type: application/json" -d "{}"', 5000);
        const j = JSON.parse(r.stdout);
        return [url, !!(j && j.data && j.data.online === true)];
      } catch (e) { return [url, false]; }
    }));
    const map = {};
    for (const [k, v] of jobs) map[k] = v;
    _epOnlineCache = { at: Date.now(), map, ready: true };
    _epOnlineInflight = null;
    return map;
  })();
  _epOnlineInflight = run;
  return run;
}

// 调账号端点 get_login_qrcode，返回规范化后的 base64 字符串（失败返回 ''）。
// refresh=true 时带 wait_ms:5000（允许挂起等 QR event），并可传 extraPayload 追加参数。
async function rawQrB64(url, auth, refresh, waitMs) {
  try {
    let payload = '{}';
    if (refresh) payload = '{"refresh":true' + (waitMs ? ',"wait_ms":' + waitMs : '') + '}';
    // payload 里含双引号，用单引号包整个 -d 参数，避免 shell 转义问题
    const r = await sh("curl -s -m 25 -X POST " + url + "/get_login_qrcode " + auth +
      " -H 'Content-Type: application/json' -d '" + payload + "'", 30000);
    const j = JSON.parse(r.stdout);
    let b64 = (j && j.data && (j.data.qrcode_base64 || j.data.qrcode)) || '';
    if (typeof b64 === 'string' && b64.indexOf('data:') === 0) b64 = b64.split(',')[1] || '';
    return b64;
  } catch (e) { return ''; }
}
// 原生界面恢复 + 点刷新（让降级态也能生成新码）。needNav=true 表示当前已有码（在二维码页），
// 需先点"返回"回账号选择页再点"其他登录方式"重进，QQ 才会生成全新码。返回点击序列是否执行。
async function nativeQrRefresh(cname, needNav) {
  if (!cname) return false;
  try {
    await sh('sh -c "docker cp /root/seapro/tools/xctl.py ' + cname + ':/tmp/xctl.py >/dev/null 2>&1"', 8000);
    let clicks;
    if (cname === 'sea3-rosmontis') {
      clicks = ['829 400'];                            // sea3：过期态刷新按钮
    } else if (needNav) {
      // 有关弹窗（下线通知/安全提醒 w21）先点确定 → 返回 → 其他登录方式（重进生成新码）→ 兜底刷新
      clicks = ['749 424', '759 425', '331 190', '603 558', '832 407'];
    } else {
      // 当前没有码（在账号选择页）→ 直接进二维码页
      clicks = ['749 424', '759 425', '603 558', '832 407'];
    }
    for (const xy of clicks) {
      await sh('docker exec ' + cname + ' python3 /tmp/xctl.py click ' + xy + ' >/dev/null 2>&1', 9000);
      await new Promise((r) => setTimeout(r, 280));
    }
    await new Promise((r) => setTimeout(r, 600));
    return true;
  } catch (e) { return false; }
}
// 按账号端点取登录二维码 PNG。
// force=true 时：① 取当前码 before → ② 原生界面关弹窗+点刷新（过期态会生成新码）→ ③ 取 after。
//   - after != before：真换到新码 → 返回新码（unchanged=false）
//   - after == before：说明二维码仍在有效期内，QQ 不给换 → **返回这张当前码**并标 unchanged:true
//     （它是界面正在显示的有效码，可正常扫；不是过期缓存，所以给用户用比空白更有意义）
//   - 只有完全取不到码（客户端掉线/无响应）才返回 error → 前端空白。
async function accountQrPng(a, force) {
  // [QR-FRESH 2026-12-06] 在线账号一律不返回二维码：online=true 时 get_login_qrcode 返回的是
  // 陈旧缓存码(lastQrCodeBase64)，早已作废=用户看到的"永远已过期"。已登录本就无需扫码。
  try {
    const uin = String(a.uin || '');
    const isSea3 = uin === '3878916785' || /:23000/.test(String(a.endpoint||''));
    const port = isSea3 ? 23000 : 23002;
    const tok = isSea3 ? 'sea3verify-token-20261121' : 'seapro-test-token-20261124';
    const st = await sh('curl -s -m 4 -X POST http://127.0.0.1:' + port + '/get_status -H "Authorization: Bearer ' + tok + '" -d "{}"', 6000);
    const jst = JSON.parse(st.stdout);
    if (jst && jst.data && jst.data.online === true) return { error: 'ONLINE', online: true };
  } catch (e) { /* 判活失败不阻断取码，按原逻辑走 */ }
  const ep = accountEndpoint(a);
  if (!ep.url) return { error: '该账号未配置反代地址（endpoint）' };
  const url = ep.url.replace(/\/+$/, '');
  const auth = '-H "Authorization: Bearer ' + ep.token + '"';
  const cname = /:23002/.test(url) ? 'seapro-rosmontis' : (/:23000/.test(url) ? 'sea3-rosmontis' : '');

  let before = '';
  if (force) before = await rawQrB64(url, auth, false);

  // 关键顺序（复用 seapro qrFetch 已验证方案）：先发带 wait_ms 的 refresh 请求挂起等 QR event，
  // 再点原生界面生成新码 event，最后 await。若先点击再请求，event 已过、API 挂不上 → 回退旧码。
  let b64;
  if (force) {
    const apiPromise = rawQrB64(url, auth, true, 5000);   // 不 await，挂起等 event
    await new Promise((r) => setTimeout(r, 250));
    await nativeQrRefresh(cname, !!before);                // 有码→返回重进；无码→直接进二维码页
    b64 = await apiPromise;                                // 等 API 拿到新码
  } else {
    b64 = await rawQrB64(url, auth, false);
  }
  if (!b64 || b64.length < 100) return { error: '客户端未返回二维码（可能已登录或暂不可用）' };

  let buf;
  try {
    buf = Buffer.from(b64, 'base64');
    if (buf.length < 100 || buf[0] !== 0x89 || buf[1] !== 0x50) return { error: '二维码数据无效' };
  } catch (e) { return { error: '二维码数据无效' }; }

  // 换一张没换到新码 = 当前码仍在有效期内；返回当前码（不判失败），由前端提示"未更换"
  const unchanged = !!(force && before && b64 === before);
  return { png: buf, unchanged };
}

// ---------------- 插件扫描 ----------------
function pluginManifest(dir) {
  const p = path.join(dir, 'package.json');
  const m = readJson(p, null);
  if (m && (m.name || m.seapro)) return { name: m.seapro && m.seapro.name || m.name, version: m.version || '', desc: m.description || '' };
  // 退化为目录名
  return { name: path.basename(dir), version: '', desc: '' };
}

function listInstalled() {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(PLUGINS, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch (e) {}
  const state = readJson(path.join(DATA, 'plugins-state.json'), {});
  // 插件简介映射（插件 package.json 无 description 时兜底）
  const descMap = readJson(path.join(ROOT, 'plugins-desc.json'), {}) || {};
  for (const name of dirs) {
    const dir = path.join(PLUGINS, name);
    const idx = path.join(dir, 'index.js');
    if (!fs.existsSync(idx)) continue;
    const man = pluginManifest(dir);
    const st = state[name] || {};
    out.push({
      name,
      version: man.version,
      desc: man.desc || descMap[name] || '',
      enabled: st.enabled !== false,
      loaded: st.loaded === true,
      error: st.error || null,
      sizeKB: Math.round(dirSize(dir) / 1024),
      mtime: fs.statSync(idx).mtimeMs,
      hasConfig: fs.existsSync(path.join(dir, 'config.json')) || fs.existsSync(path.join(DATA, 'plugin-config', name + '.json')),
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

function dirSize(d) {
  let s = 0;
  try {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) s += dirSize(p); else { try { s += fs.statSync(p).size; } catch (x) {} }
    }
  } catch (e) {}
  return s;
}

function listMarket() {
  const out = [];
  let files = [];
  try { files = fs.readdirSync(MARKET).filter((f) => f.endsWith('.json')); } catch (e) {}
  const installed = new Set(listInstalled().map((p) => p.name));
  for (const f of files) {
    const m = readJson(path.join(MARKET, f), null);
    if (!m || !m.name) continue;
    out.push({
      name: m.name, version: m.version || '', desc: m.desc || '',
      source: m.source || '', author: m.author || 'local',
      installed: installed.has(m.name),
      updatedAt: m.updatedAt || 0,
      kind: 'plugin',
    });
  }
  // 内置适配器也作为市场条目（统一管理：装/卸 = 启用/禁用）；installed 取"实际运行"而非配置
  const botState = readJson(path.join(DATA, 'bot-state.json'), {});
  const runningAdapters = new Set((botState.adapters || []).filter((x) => x && x.status === 'running').map((x) => x.name));
  for (const a of listAdapters()) {
    out.push({
      name: a.name,
      version: 'builtin',
      desc: a.label + '（内置适配器：启用后即接入该通道）',
      source: 'builtin:adapter',
      author: 'builtin',
      installed: runningAdapters.has(a.name),
      enabled: !!a.enabled,
      updatedAt: 0,
      kind: 'adapter',
      sourceType: a.source,
    });
  }
  out.sort((a, b) => (a.kind === b.kind ? b.updatedAt - a.updatedAt : (a.kind === 'plugin' ? -1 : 1)));
  return out;
}

// ---------- 插件分发源（独立目录，与客户端解耦） ----------
// 客户端 plugins 目录可以被清空/移走，分发源必须独立存在 → data/plugins-dist/
const DIST = path.join(DATA, 'plugins-dist');

/** 把 bot/plugins 发布到独立分发目录（运维/首次自动执行） */
function publishToDist() {
  let n = 0;
  try {
    fs.mkdirSync(DIST, { recursive: true });
    const dirs = fs.readdirSync(PLUGINS, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    for (const name of dirs) {
      const srcDir = path.join(PLUGINS, name);
      const dstDir = path.join(DIST, name);
      let any = false;
      let files = [];
      try { files = fs.readdirSync(srcDir); } catch (e) { continue; }
      for (const f of files) {
        // 复制插件目录内所有 js/json（含子模块 precise_api.js / baiduRenew.js / vip_core.js）
        if (!/\.(js|json)$/.test(f) || f.endsWith('.bak')) continue;
        fs.mkdirSync(dstDir, { recursive: true });
        fs.copyFileSync(path.join(srcDir, f), path.join(dstDir, f));
        any = true;
      }
      if (any) n++;
    }
    const base = path.join(PLUGINS, 'base-plugin.js');
    if (fs.existsSync(base)) fs.copyFileSync(base, path.join(DIST, '_base.js'));
  } catch (e) { /* 发布失败不阻断 */ }
  return n;
}
/** 分发目录里有哪些插件（若无则先尝试从 bot/plugins 自动发布一次） */
function distPlugins() {
  try {
    const names = fs.readdirSync(DIST, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    if (!names.length) { publishToDist(); return fs.readdirSync(DIST, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); }
    return names;
  } catch (e) { publishToDist(); return []; }
}

// ---------- 设备控制台（只读；不碰生产，不刷新登录码） ----------
// 设备控制台对接 seapro 自己的测试容器（与生产 Rosmontis 完全分离）
const ROSMONTIS_URL = process.env.ROSMONTIS_API_URL || 'http://127.0.0.1:23002';
const ROSMONTIS_TOKEN = process.env.ROSMONTIS_TOKEN || 'seapro-test-token-20261124';

function readSeaproHeartbeat() { return readJson(path.join(ROOT, 'data', 'run', 'heartbeat.json'), null); }
function readSeaproRole() { try { return fs.readFileSync(path.join(ROOT, 'data', 'run', 'framework.role'), 'utf8').trim(); } catch (e) { return null; } }

/** 解析 lpstat -p -d 输出（只读，不下发任何打印动作） */
function parsePrinters(text) {
  const lines = String(text || '').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(/^printer\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const name = m[1];
    const rest = m[2].trim();
    let status = 'unknown';
    if (/now printing/i.test(rest)) status = 'printing';
    else if (/is idle/i.test(rest)) status = 'idle';
    else if (/disabled/i.test(rest)) status = 'disabled';
    // 原因常在行尾 '-' 之后的下一行（lpstat 多行格式）
    let reason = '';
    const tail = rest.match(/-\s*(.*)$/);
    if (tail) {
      reason = (tail[1] || '').trim();
      if (!reason && i + 1 < lines.length) {
        const next = lines[i + 1].trim();
        if (next && !/^printer\s/.test(next) && !/^system default/.test(next)) {
          reason = next.replace(/^-\s*/, '');
          i++; // 吃掉这一行
        }
      }
    }
    out.push({ name, status, detail: rest, reason });
  }
  const def = (String(text || '').match(/system default destination:\s*(\S+)/) || [])[1] || '';
  return { printers: out, defaultPrinter: def };
}

/** ---------------- 设备控制台 API ---------------- */
async function deviceApi(req, res, url, body, p, m) {
  // 容器选择（测试 seapro / 生产 sea3），默认 seapro
  const CONTAINERS = { seapro: 'seapro-rosmontis', sea3: 'sea3-rosmontis' };
  const pickContainer = (v) => CONTAINERS[String(v || 'seapro').toLowerCase()] || CONTAINERS.seapro;
  // 各容器的 OneBot HTTP 端点（判断真实登录态用）
  const CQ_ENDPOINTS = {
    'seapro-rosmontis': { url: 'http://127.0.0.1:23002', token: 'seapro-test-token-20261124' },
    'sea3-rosmontis': { url: 'http://127.0.0.1:23000', token: 'sea3verify-token-20261121' },
  };
  const containerOnline = async (cname) => {
    const c = CQ_ENDPOINTS[cname];
    if (!c) return null;
    try {
      const r = await sh(
        'curl -s -m 5 -X POST ' + c.url + '/get_status -H "Authorization: Bearer ' + c.token +
        '" -H "Content-Type: application/json" -d "{}"',
        8000
      );
      if (!r.ok || !r.stdout) return null;
      const j = JSON.parse(r.stdout);
      return !!(j && j.data && j.data.online === true);
    } catch (e) { return null; }
  };

  // 取二维码。核心（2026-11-29 实测）：
  //   seapro 未登录时 renderer bridge 降级，getQRCodePicture 单独调用只会回退缓存旧码；
  //   只有「API 带 refresh:true 等待 QR event」+「原生界面点击刷新按钮生成新码」并发，
  //   新码才会经 QR event 写入 lastQrCodeBase64，API 才能拿到真新码。
  //   plain 拉取仍直接读缓存，速度快、稳定可扫。
  const qrFetch = async (c, cname, doRefresh) => {
    const curlQr = (payload) =>
      'curl -s -m 20 -X POST ' + c.url + '/get_login_qrcode ' +
      '-H "Authorization: Bearer ' + c.token + '" -H "Content-Type: application/json" -d ' + payload;
    if (!doRefresh) return await sh(curlQr("'{}'"), 25000);
    // 1) 先把 xctl 放进容器（供点击原生刷新按钮）
    await sh('docker cp /root/seapro/tools/xctl.py ' + cname + ':/tmp/xctl.py >/dev/null 2>&1', 8000);
    // 2) 起 API refresh（refresh:true 会开 waitQrEvent 等新码事件，wait_ms 上限 5000ms）
    const apiP = sh(curlQr("'{\"refresh\":true,\"wait_ms\":4000}'"), 25000);
    await new Promise((r) => setTimeout(r, 300));
    // 3) 并发触发 QQ 原生刷新：先点掉可能的「下线通知」弹窗，再点二维码区刷新按钮。
    //    坐标基于 1280x800 登录页；两步都容错，点错位置无害。
    await sh(
      'docker exec ' + cname + ' python3 /tmp/xctl.py click 756 428 >/dev/null 2>&1; ' +
      'docker exec ' + cname + ' python3 /tmp/xctl.py click 832 407 >/dev/null 2>&1',
      18000
    );
    return await apiP;
  };

  // 容器原生画面反射：ffmpeg x11grab 截一帧，直接回 PNG 二进制（前端 img 加载）
  if (p === '/device/screen.png' && m === 'GET') {
    const cname = pickContainer(url.searchParams.get('container'));
    try {
      const r = await sh(
        'docker exec ' + cname + ' sh -c "DISPLAY=:99 ffmpeg -f x11grab -video_size 1280x800 -i :99 -frames:v 1 -f image2 -vcodec png - 2>/dev/null" | base64 -w0',
        20000
      );
      const b64 = String(r.stdout || '').trim();
      if (!r.ok || b64.length < 200) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('screenshot failed');
        return;
      }
      const buf = Buffer.from(b64, 'base64');
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'Content-Length': buf.length });
      res.end(buf);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('error: ' + (e && e.message));
    }
    return;
  }

  // 远程输入：在容器 X11 上注入 点击/移动/按键（控制台画面直接操作）
  if (p === '/device/input' && m === 'POST') {
    const b = body || {};
    const cname = pickContainer(b.container);
    const action = String(b.action || 'click');
    const x = Number(b.x);
    const y = Number(b.y);
    let cmd;
    if (action === 'click' || action === 'move') {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return json(res, 400, { ok: false, error: 'x/y 必填' });
      if (x < 0 || y < 0 || x > 4000 || y > 4000) return json(res, 400, { ok: false, error: '坐标越界' });
      cmd = action + ' ' + Math.round(x) + ' ' + Math.round(y);
    } else if (action === 'key') {
      const k = String(b.key || '');
      if (!/^[A-Za-z0-9_]{1,24}$/.test(k)) return json(res, 400, { ok: false, error: 'key 非法' });
      cmd = 'key ' + k;
    } else {
      return json(res, 400, { ok: false, error: 'unknown action: ' + action });
    }
    try {
      const r = await sh(
        'docker cp /root/seapro/tools/xctl.py ' + cname + ':/tmp/xctl.py >/dev/null 2>&1; ' +
        'docker exec ' + cname + ' python3 /tmp/xctl.py ' + cmd,
        18000
      );
      const out = String(r.stdout || '').trim();
      const err = String(r.stderr || '').trim();
      return json(res, 200, { ok: !!r.ok && !err, out: out.slice(0, 200), err: err.slice(0, 200), cmd, container: cname });
    } catch (e) {
      return json(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  }

  // ---- 预设账密（用于掉线后自动登录）----
  // 存储: data/credentials.json (0600)，key = 容器名
  const CRED_FILE = path.join(DATA, 'credentials.json');
  const readCreds = () => readJson(CRED_FILE, {}) || {};
  const writeCreds = (o) => { writeJson(CRED_FILE, o); try { fs.chmodSync(CRED_FILE, 0o600); } catch (e) { } };

  if (p === '/device/credentials' && m === 'POST') {
    const b = body || {};
    const c = pickContainer(b.container);
    const all = readCreds();
    all[c] = { account: String(b.account || '').trim(), password: String(b.password || ''), ts: Date.now() };
    writeCreds(all);
    return json(res, 200, { ok: true, container: c, account: all[c].account, note: '已保存（仅本机 0600）' });
  }
  if (p === '/device/credentials' && m === 'GET') {
    const all = readCreds();
    const c = pickContainer(url.searchParams.get('container'));
    const e = all[c];
    return json(res, 200, { ok: true, container: c, account: e ? e.account : null, hasPassword: !!(e && e.password), ts: e ? e.ts : null });
  }

  // 用预设账密自动登录：聚焦密码框 → 清空 → 输密码 → （可选）勾自动登录 → 点登录
  if (p === '/device/autologin' && m === 'POST') {
    const b = body || {};
    const c = pickContainer(b.container);
    const cred = readCreds()[c];
    if (!cred || !cred.password) return json(res, 400, { ok: false, error: '该容器未配置账密，请先在控制台填写' });
    const steps = [];
    const run = async (cmd, label, timeout) => {
      try {
        const r = await sh(
          'docker cp /root/seapro/tools/xctl.py ' + c + ':/tmp/xctl.py >/dev/null 2>&1; ' +
          'docker exec ' + c + ' python3 /tmp/xctl.py ' + cmd,
          timeout || 15000
        );
        steps.push({ step: label, ok: !!r.ok, out: String(r.stdout || '').trim().slice(0, 80) });
      } catch (e) {
        steps.push({ step: label, ok: false, error: String((e && e.message) || e).slice(0, 120) });
      }
    };
    // 密码走 stdin（避免出现在 ps 参数里）：xctl 支持 type-stdin
    const pwCmd = 'type-stdin';
    const pwB64 = Buffer.from(cred.password, 'utf8').toString('base64');
    await run('click 502 398', 'focus-password');
    await run('clear', 'clear-password');
    try {
      const r = await sh(
        'echo ' + Buffer.from(cred.password, 'utf8').toString('base64') + ' | base64 -d | ' +
        'docker exec -i ' + c + ' python3 /tmp/xctl.py ' + pwCmd,
        20000
      );
      steps.push({ step: 'type-password', ok: !!r.ok, out: String(r.stdout || '').trim().slice(0, 80) });
    } catch (e) {
      steps.push({ step: 'type-password', ok: false, error: String((e && e.message) || e).slice(0, 120) });
    }
    await run('click 385 447', 'click-auto-login');
    // 关键：不勾协议「登录」会被协议弹窗拦下
    await run('click 379 536', 'check-agreement');
    await run('click 504 498', 'click-login');
    // 若弹出「服务协议与隐私政策」确认框，点「同意并继续」
    await run('click 666 441', 'agree-protocol-dialog');
    return json(res, 200, {
      ok: true, container: c, account: cred.account, steps,
      hint: '5~10 秒后看画面/在线状态；若提示密码错误则账密不对，若弹验证码需人工',
    });
  }
  //   Escape 关弹窗 → 点「确定」(若有) → 点「刷新」换新码 → 点「自动登录」
  // 坐标基于 1280x800 固定布局；每步都容错，失败不影响后续。
  if (p === '/device/revive' && m === 'POST') {
    const b = body || {};
    const cname = pickContainer(b.container);
    const steps = [];
    const run = async (cmd, label) => {
      try {
        const r = await sh(
          'docker cp /root/seapro/tools/xctl.py ' + cname + ':/tmp/xctl.py >/dev/null 2>&1; ' +
          'docker exec ' + cname + ' python3 /tmp/xctl.py ' + cmd,
          15000
        );
        steps.push({ step: label, ok: !!r.ok, out: String(r.stdout || '').trim().slice(0, 80) });
      } catch (e) {
        steps.push({ step: label, ok: false, error: String((e && e.message) || e).slice(0, 120) });
      }
    };
    await run('key Escape', 'escape-close-dialog');
    await run('click 636 366', 'click-ok');
    await run('click 814 406', 'click-refresh-qr');
    await run('click 385 447', 'click-auto-login');
    return json(res, 200, { ok: true, container: cname, steps, hint: '刷新画面确认：二维码应为新码，自动登录应已勾选' });
  }

  // 二维码：直接调容器的 Rosmontis get_login_qrcode（返回 147x147 1-bit 真码，约 600 字节）
  // ?refresh=1 → 传 {refresh:true} 强制换新码。已登录返回 409。
  if (p === '/device/qr.png' && m === 'GET') {
    const cname = pickContainer(url.searchParams.get('container'));
    const doRefresh = url.searchParams.get('refresh') === '1';
    const c = CQ_ENDPOINTS[cname];
    if (!c) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('unknown container');
      return;
    }
    // 已登录 → 409（不需要二维码）
    if (await containerOnline(cname) === true) {
      res.writeHead(409, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: '该容器已登录，无需二维码' }));
      return;
    }
    try {
      const r = await qrFetch(c, cname, doRefresh);
      if (!r.ok || !r.stdout) throw new Error('容器无响应');
      const j = JSON.parse(r.stdout);
      let b64 = (j && j.data && (j.data.qrcode_base64 || j.data.qrcode)) || '';
      if (typeof b64 === 'string' && b64.indexOf('data:') === 0) b64 = b64.split(',')[1] || '';
      if (!b64) throw new Error('响应无二维码字段');
      const buf = Buffer.from(b64, 'base64');
      if (buf.length < 100 || buf[0] !== 0x89 || buf[1] !== 0x50) throw new Error('不是有效 PNG');
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'Content-Length': buf.length });
      res.end(buf);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
    }
    return;
  }

  // 两容器的账号状态（供登录卡片渲染：头像/昵称/QQ/在线）
  if (p === '/device/accounts' && m === 'GET') {
    // 性能修复（2026-11-30）：原来每容器串行等 get_status(5s)+get_login_info(5s)，sea3 不可达时稳定 5.1s，
    // 前端一有轮询就把浏览器连接池占满 → 全站切页卡 5-10s。改为：两请求并发 + 2s 短超时 + 5s 缓存。
    const nowDA = Date.now();
    if (global.__devAccCache && nowDA - global.__devAccCache.at < 5000) {
      return json(res, 200, Object.assign({}, global.__devAccCache.data, { cached: true }));
    }
    const KEY = { 'seapro-rosmontis': 'seapro', 'sea3-rosmontis': 'sea3' };
    const out = {};
    const jobs = Object.keys(CQ_ENDPOINTS).map(async (cname) => {
      const c = CQ_ENDPOINTS[cname];
      const key = KEY[cname] || cname;
      const [rs, rl] = await Promise.all([
        sh('curl -s -m 2 -X POST ' + c.url + '/get_status -H "Authorization: Bearer ' + c.token +
          '" -H "Content-Type: application/json" -d "{}"', 4000),
        sh('curl -s -m 2 -X POST ' + c.url + '/get_login_list -H "Authorization: Bearer ' + c.token +
          '" -H "Content-Type: application/json" -d "{}"', 4000),
      ]);
      let online = null, user_id = null, nickname = null, faceUrl = null;
      try {
        if (rs.ok && rs.stdout) {
          const j = JSON.parse(rs.stdout);
          online = !!(j && j.data && j.data.online === true);
        }
      } catch (e) { }
      try {
        if (rl.ok && rl.stdout) {
          const j = JSON.parse(rl.stdout);
          const arr = (j && j.data) || [];
          // [KERNEL-ACCOUNT] 账号真相源 = QQ 内核 get_login_list；取真正登录的那条，
          // 绝不读 get_login_info 的预置 selfUin / 缓存（曾显示假的 2223932380）。
          const real = Array.isArray(arr)
            ? (arr.find((x) => x && (x.isUserLogin || x.isQuickLogin)) || arr.find((x) => x && x.uin) || null)
            : null;
          if (real && real.uin && Number(real.uin) > 0) {
            user_id = String(real.uin);
            nickname = real.nickName || real.nickname || null;
            faceUrl = real.faceUrl || null;
          }
        }
      } catch (e) { }
      // 判活仍以 get_status.online 为准；内核账号仅在真正在线时才算 loggedIn
      out[key] = { online, loggedIn: !!(user_id && online), user_id, nickname, faceUrl };
    });
    await Promise.all(jobs);
    // [LASTGOOD 2026-12-10] 内核getLoginList间歇超时返回null时，保留上次有效账号，
    // 避免前端fallback回accounts.json静态旧值（曾显示已迁走的旧号昵称/头像）。
    try {
      const lg = global.__devAccLastGood || {};
      for (const key of ['seapro','sea3']) {
        if (out[key] && !out[key].user_id && lg[key]) {
          out[key].user_id = lg[key].user_id;
          out[key].nickname = lg[key].nickname;
          out[key].faceUrl = lg[key].faceUrl;
          out[key].stale = true;
        }
        if (out[key] && out[key].user_id) {
          lg[key] = { user_id: out[key].user_id, nickname: out[key].nickname, faceUrl: out[key].faceUrl };
        }
      }
      global.__devAccLastGood = lg;
    } catch (e) { /* 兜底异常不影响返回 */ }
    // [UIN-SELFHEAL 2026-12-10] 内核实时号写回 accounts.json：换号扫码后闸门/出站/显示自动跟随，
    // 根治"静态uin与实际登录号脱节"（曾致换号后群内零回复、卡片显示旧号）。
    try {
      const ACC_FILE = path.join(DATA, 'accounts.json');
      const accCfg = readJson(ACC_FILE, null);
      if (accCfg && Array.isArray(accCfg.accounts)) {
        let accDirty = false;
        for (const item of accCfg.accounts) {
          if (!item || !item.enabled) continue;
          const isSea3 = String(item.endpoint || '').indexOf('23000') >= 0;
          const key = isSea3 ? 'sea3' : 'seapro';
          const live = out[key];
          if (live && live.loggedIn && live.user_id && String(item.uin || '') !== String(live.user_id)) {
            item.uin = String(live.user_id);
            item.remark = '2026-12-10 UIN-SELFHEAL: 内核实时号自动同步(' + key + ' -> ' + item.uin + ')';
            accDirty = true;
          }
        }
        if (accDirty) {
          fs.writeFileSync(ACC_FILE, JSON.stringify(accCfg, null, 2) + '\n');
          console.log('[ACC-SELFHEAL] accounts.json uin 已按内核实时号更新');
        }
      }
    } catch (e) { /* 自愈异常不影响接口返回 */ }
    const payload = { ok: true, accounts: out, ts: Date.now() };
    global.__devAccCache = { at: Date.now(), data: payload };
    return json(res, 200, payload);
  }

  if (p === '/device/status' && m === 'GET') {
    const hb = readSeaproHeartbeat();
    const role = readSeaproRole();
    const botState = readJson(path.join(DATA, 'bot-state.json'), {});
    const age = hb && hb.ts ? Date.now() - hb.ts : null;
    const botAlive = age != null && age < 90000;
    // Rosmontis 登录态：必须用 get_status.online（get_login_info 掉线后返回缓存 = 幽灵在线）
    let account = null;
    let accountOnline = null;
    try {
      // 先拿账号信息（昵称/头像），再拿真实在线状态
      const r = await sh(
        'curl -s -m 6 -X POST ' + ROSMONTIS_URL + '/get_login_info ' +
        '-H "Authorization: Bearer ' + ROSMONTIS_TOKEN + '" -H "Content-Type: application/json" -d "{}"',
        9000
      );
      if (r.ok && r.stdout) {
        const j = JSON.parse(r.stdout);
        const uid = j && j.data && j.data.user_id;
        if (uid && Number(uid) > 0) {
          account = {
            user_id: String(uid),
            nickname: (j.data.nickname || ''),
            avatar: 'https://q1.qlogo.cn/g?b=qq&nk=' + String(uid) + '&s=100',
          };
        }
      }
      const rs = await sh(
        'curl -s -m 6 -X POST ' + ROSMONTIS_URL + '/get_status ' +
        '-H "Authorization: Bearer ' + ROSMONTIS_TOKEN + '" -H "Content-Type: application/json" -d "{}"',
        9000
      );
      if (rs.ok && rs.stdout) {
        const js = JSON.parse(rs.stdout);
        accountOnline = !!(js && js.data && js.data.online === true);
      } else {
        accountOnline = false;
      }
    } catch (e) { accountOnline = null; }
    // 通道层：取"有实际连接"的 QQ 类适配器（兼容改名前后：ros-qq / ncqq / qq）
    const qqAdp = (botState.adapters || []).find((a) => /^(ros-qq|ncqq|qq)$/.test(a.name) && a.status === 'running' && a.conn && a.conn.clients > 0);
    const channelOk = !!qqAdp;
    return json(res, 200, {
      ok: true,
      role,
      tier: role === 'SEA3_ACTIVE' ? 'L3' : (role === 'SEA1_ACTIVE' ? 'L2' : 'L1'),
      heartbeat: hb ? Object.assign({}, hb, { age_ms: age }) : null,
      layers: {
        account_online: accountOnline,
        bot_alive: botAlive,
        channel_ok: channelOk,
        duty_ok: !!(accountOnline === true && botAlive && channelOk),
      },
      account,
      adapters: botState.adapters || [],
      ts: Date.now(),
    });
  }

  // 框架矩阵（只读）：seapro/生产 role + 各 bot 进程状态
  if (p === '/device/frameworks' && m === 'GET') {
    // pm2 jlist 全量约 1.3s，30 秒内复用缓存（页面首屏靠这个提速）
    const nowFw = Date.now();
    if (global.__fwCache && nowFw - global.__fwCache.at < 30000) {
      return json(res, 200, Object.assign({}, global.__fwCache.data, { cached: true }));
    }
    let prodRole = null;
    try { prodRole = fs.readFileSync('/root/sea2/run/framework.role', 'utf8').trim(); } catch (e) { }
    let procs = [];
    try {
      const r = await sh('pm2 jlist', 9000);
      const arr = JSON.parse(r.stdout || '[]');
      procs = arr
        .filter((x) => /bot|watchdog|qr|napcat|probe|patcher/.test(x.name))
        .map((x) => ({ name: x.name, status: (x.pm2_env || {}).status, restarts: (x.pm2_env || {}).restart_time }));
    } catch (e) { }
    let ports = [];
    try {
      const r = await sh("ss -ltn 2>/dev/null | awk 'NR>1{print $4}' | sed 's/.*://' | sort -un | grep -E '^(13011|13012|13021|13031|13032|23000|23002|9093|9094|9095|9096)$'", 6000);
      ports = String(r.stdout || '').split('\n').filter(Boolean);
    } catch (e) { }
    const outFw = {
      ok: true,
      seaproRole: readSeaproRole(),
      prodRole,
      procs,
      listeningPorts: ports,
      ts: Date.now(),
    };
    global.__fwCache = { at: nowFw, data: outFw };
    return json(res, 200, outFw);
  }

  // 授权/双系统状态（只读）
  if (p === '/device/license' && m === 'GET') {
    const lic = readJson(path.join(BOT, 'license.json'), null);
    // 生产双系统（带 token，13011 的管理端点需要）
    let prodDual = null;
    try {
      let tk = '';
      try { tk = (fs.readFileSync('/root/sea2/napcat/ops.env', 'utf8').match(/^WEB_ADMIN_TOKEN=(.+)$/m) || [])[1] || ''; } catch (e) { }
      const r = await sh('curl -s -m 6 -H "x-web-token: ' + tk.trim() + '" http://127.0.0.1:13011/api/dual/status', 9000);
      if (r.ok && r.stdout) prodDual = JSON.parse(r.stdout);
    } catch (e) { }
    let out = null;
    if (lic) {
      const exp = lic.expires_at !== undefined ? Number(lic.expires_at) : null;
      const permanent = exp === 0;
      const active = !!lic.code && (permanent || (exp && exp * 1000 > Date.now()));
      out = {
        code: lic.code || null,
        customer: lic.customer || null,
        active,
        permanent,
        expiresAt: exp,
        machineId: lic.machine_id || null,
        features: lic.features || [],
        maxGroups: lic.max_groups != null ? lic.max_groups : null,
      };
    }
    return json(res, 200, { ok: true, license: out, prodDual, ts: Date.now() });
  }

  // 扫码登录：拉测试容器的二维码（refresh=true 强制换新码）
  if (p === '/device/qr' && m === 'POST') {
    const refresh = !!(body && body.refresh);
    const r = await sh(
      'curl -s -m 25 -X POST ' + ROSMONTIS_URL + '/get_login_qrcode ' +
      '-H "Authorization: Bearer ' + ROSMONTIS_TOKEN + '" -H "Content-Type: application/json" ' +
      '-d "{\"refresh\":' + (refresh ? 'true' : 'false') + (refresh ? ',\"wait_ms\":4000' : '') + '}"',
      32000
    );
    let data = null;
    try { const j = JSON.parse(r.stdout); data = (j && j.data) || null; } catch (e) { data = null; }
    if (!data) return json(res, 500, { ok: false, error: '二维码接口无有效返回', output: String(r.stdout || r.stderr || '').slice(0, 300) });
    const img = data.qrcode_base64 || data.qrcode || null;
    return json(res, 200, {
      ok: true,
      online: !!data.online,
      image: img,
      imageKind: img ? String(img).slice(0, 30) : null,
      size: img ? String(img).length : 0,
    });
  }

  if (p === '/device/printers' && m === 'GET') {
    const r = await sh('lpstat -p -d 2>/dev/null', 9000);
    const parsed = parsePrinters(r.stdout);
    return json(res, 200, { ok: true, printers: parsed.printers, defaultPrinter: parsed.defaultPrinter, raw: r.stdout });
  }

  return json(res, 404, { ok: false, error: 'unknown device api: ' + p });
}

// ---------- 岗位（Slot）管理：与 bot 共享 data/slots.json ----------
const SLOTS_FILE = path.join(DATA, 'slots.json');
function readSlots() {
  const o = readJson(SLOTS_FILE, null) || {};
  return {
    platform: o.platform || 'qq',
    activeSlot: o.activeSlot === undefined ? null : o.activeSlot,
    manualAt: Number(o.manualAt) || 0,
    slots: Array.isArray(o.slots) ? o.slots : [],
  };
}
function writeSlots(o) { writeJson(SLOTS_FILE, o); }
/** 当前在线账号集合（从 bot-state 的 selfIds 拼 <adapter>:<uin>） */
function onlineAccounts() {
  const st = readJson(path.join(DATA, 'bot-state.json'), {});
  const set = new Set();
  const ids = st.selfIds || {};
  for (const adapter of Object.keys(ids)) {
    for (const id of (ids[adapter] || [])) set.add(adapter + ':' + String(id));
  }
  return set;
}

// ---------- 适配器接入账号注册表（每平台可配多账号）----------
// data/accounts.json:
// { "accounts": [
//     { "account":"ros-qq:382740461", "adapter":"ros-qq", "platform":"qq",
//       "uin":"382740461", "label":"主号", "enabled":true, "remark":"", "addedAt": 1730000000000 }
// ] }
const ACCOUNTS_FILE = path.join(DATA, 'accounts.json');
function readAccounts() {
  const o = readJson(ACCOUNTS_FILE, null);
  const list = (o && Array.isArray(o.accounts)) ? o.accounts : [];
  return { accounts: list.filter((a) => a && a.account).map(normalizeAccount) }; // [FIX 2026-12-10] uin允许空(待扫码自愈),否则2号岗卡片消失
}
function writeAccounts(o) { writeJson(ACCOUNTS_FILE, o); }
function normalizeAccount(a) {
  const account = String(a.account || '').trim();
  const adapter = String(a.adapter || account.split(':')[0] || '').trim();
  const uin = String(a.uin || account.split(':')[1] || '').trim();
  return {
    account, adapter, uin,
    platform: String(a.platform || 'qq').trim(),
    label: String(a.label || uin || ''),
    enabled: a.enabled !== false,
    remark: String(a.remark || ''),
    addedAt: Number(a.addedAt) || Date.now(),
    // 连接参数：反代地址 + token（留空则用适配器预制默认）
    endpoint: String(a.endpoint || '').trim(),
    apiToken: String(a.apiToken || '').trim(),
  };
}
/** 已知适配器名（来自 listAdapters，供账号接入校验） */
function knownAdapterNames() {
  const names = new Set();
  try { for (const a of listAdapters()) names.add(a.name); } catch (e) { }
  // 有预制默认参数的适配器（如 sea3）也视为合法，支持反代地址接入任意已运行客户端
  for (const k of Object.keys(ADAPTER_DEFAULTS)) names.add(k);
  return Array.from(names);
}

async function slotApi(req, res, url, body, p, m) {
  if (p === '/slots' && m === 'GET') {
    const o = readSlots();
    const reg = readAccounts();
    // 在线判据与 /accounts 一致：只认账号所连客户端 get_status.online（selfIds 会幽灵在线）
    const epMap = await endpointOnlineMap(reg.accounts, false);
    const resolveOnline = (account) => {
      if (!account) return false;
      let a = reg.accounts.find((x) => x.account === account);
      if (!a) { const [adapter, uin] = String(account).split(':'); a = { adapter, uin, account }; }
      const ep = accountEndpoint(a);
      return !!ep.url && epMap[ep.url] === true;
    };
    // 候选账号 = 已登记且启用的接入账号（不再用 selfIds 回退，避免把幽灵账号列进候选）
    const candidates = reg.accounts.filter((a) => a.enabled).map((a) => a.account);
    const slots = o.slots.slice().sort((a, b) => Number(a.id) - Number(b.id)).map((s) => ({
      id: s.id, label: s.label || (s.id + '号岗'), account: s.account || '',
      enabled: s.enabled !== false, remark: s.remark || '',
      online: resolveOnline(s.account), active: Number(o.activeSlot) === Number(s.id),
    }));
    return json(res, 200, {
      ok: true, platform: o.platform, activeSlot: o.activeSlot, manualAt: o.manualAt,
      slots, candidates,
    });
  }

  if (p === '/slots' && m === 'POST') {
    const b = body || {};
    const id = Number(b.id);
    if (!Number.isFinite(id) || id <= 0) return json(res, 400, { ok: false, error: 'id 必须是正整数' });
    const o = readSlots();
    const next = {
      id,
      account: String(b.account || '').trim(),
      label: String(b.label || (id + '号岗')),
      enabled: b.enabled !== false,
      remark: String(b.remark || ''),
    };
    const idx = o.slots.findIndex((s) => Number(s.id) === id);
    if (idx >= 0) o.slots[idx] = next; else o.slots.push(next);
    writeSlots(o);
    return json(res, 200, { ok: true, slot: next, note: 'bot 15 秒内感知' });
  }

  let ms = p.match(/^\/slots\/(\d+)$/);
  if (ms && m === 'DELETE') {
    const id = Number(ms[1]);
    const o = readSlots();
    o.slots = o.slots.filter((s) => Number(s.id) !== id);
    if (Number(o.activeSlot) === id) o.activeSlot = null;
    writeSlots(o);
    return json(res, 200, { ok: true });
  }

  let ma = p.match(/^\/slots\/(\d+)\/activate$/);
  if (ma && m === 'POST') {
    const id = Number(ma[1]);
    const o = readSlots();
    if (!o.slots.some((s) => Number(s.id) === id)) return json(res, 404, { ok: false, error: '岗位不存在' });
    o.activeSlot = id;
    o.manualAt = Date.now();   // 手动保护：5 分钟内不被自动顺位覆盖
    writeSlots(o);
    const slot = o.slots.find((s) => Number(s.id) === id);
    // [DUTY-ANNOUNCE-DIRECT] 切岗成功即发播报（异步，不阻塞响应）
    try { announceDutyChange(slot.account); } catch (e) {}
    return json(res, 200, { ok: true, activeSlot: id, account: slot.account, note: '已手动上岗，立即播报已触发' });
  }

  return json(res, 404, { ok: false, error: 'unknown slot api: ' + p });
}

// ---------- 适配器接入账号 API ----------
async function accountsApi(req, res, url, body, p, m) {
  // 按账号取登录二维码（设备控制台账号卡片用）
  if (p === '/accounts/qr.png' && m === 'GET') {
    const account = String(url.searchParams.get('account') || '').trim();
    const force = url.searchParams.get('refresh') === '1';
    const a = readAccounts().accounts.find((x) => x.account === account);
    if (!a) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('unknown account'); return; }
    const r = await accountQrPng(a, force);
    if (r.error) {
      // [QR-FRESH] 在线账号 → 410：前端据此隐藏二维码、显示"已登录无需扫码"，绝不展示作废的缓存码
      if (r.error === 'ONLINE') {
        res.writeHead(410, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, online: true, error: '该账号已登录，无需二维码' }));
        return;
      }
      // 真的取不到码（客户端掉线/无响应）→ 409，前端显示空白
      res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: r.error }));
      return;
    }
    // unchanged=1：换一张没换到新码（当前码仍在有效期内），返回的就是当前有效码
    const hdr = { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'Content-Length': r.png.length };
    if (r.unchanged) hdr['X-Qr-Unchanged'] = '1';
    // [QR-FRESH] 换新成功标记：前端据此重置"码时效倒计时"
    if (force && !r.unchanged) hdr['X-Qr-Fresh'] = '1';
    res.writeHead(200, hdr);
    res.end(r.png);
    return;
  }
  if (p === '/accounts' && m === 'GET') {
    const reg = readAccounts();
    const online = onlineAccounts();
    const st = readJson(path.join(DATA, 'bot-state.json'), {});
    const selfIds = st.selfIds || {};
    // 在线判据（2026-11-30 修正）：唯一可信 = 账号所连客户端 get_status.online。
    // bot 的 selfIds 仅代表 OneBot 通道连着（QQ 进程活着），账号掉线后 selfIds 仍可能有值
    // → 用它会"幽灵在线"（显示在线但实际掉线、发不出消息、也不显示二维码）。故 selfIds 不作在线依据。
    const epMap = await endpointOnlineMap(reg.accounts, false);
    const isOnline = (a) => {
      const ep = accountEndpoint(a);
      return !!ep.url && epMap[ep.url] === true;
    };
    // 未登记但已连接的账号也一并返回（标记 registered:false），方便用户看到"待登记"的账号
    const list = reg.accounts.map((a) => {
      const ep = accountEndpoint(a);
      const epOn = !!ep.url && epMap[ep.url] === true;
      return Object.assign({}, a, {
        online: epOn,
        registered: true,
        connected: (selfIds[a.adapter] || []).map(String).includes(a.uin) || epOn,
        endpoint: ep.url,
        endpointSource: ep.source,
        hasCustomEndpoint: !!a.endpoint,
      });
    });
    const known = new Set(reg.accounts.map((a) => a.account));
    for (const acc of online) {
      if (known.has(acc)) continue;
      const [adapter, uin] = acc.split(':');
      const adpDef = (listAdapters().find((x) => x.name === adapter) || {});
      list.push({
        account: acc, adapter, platform: adpDef.platform || 'qq', uin,
        label: uin, enabled: true, remark: '（自动发现：通道已连但未登记，未确认账号在线）', addedAt: 0,
        // 自动发现的账号没有 endpoint，无法确认 QQ 真实在线 → 一律标离线，避免幽灵在线
        online: false, registered: false, connected: true,
      });
    }
    // 在岗账号（从 slots.json 的 activeSlot 反查）
    const slots = readSlots();
    const activeSlot = slots.slots.find((s) => Number(s.id) === Number(slots.activeSlot));
    const activeAccount = activeSlot ? activeSlot.account : null;
    return json(res, 200, {
      ok: true, accounts: list, activeAccount,
      adapters: listAdapters().map((a) => ({ name: a.name, label: a.label, platform: a.platform, enabled: a.enabled })),
      ts: Date.now(),
    });
  }

  if (p === '/accounts' && m === 'POST') {
    const b = body || {};
    let adapter = String(b.adapter || '').trim();
    let uin = String(b.uin || '').trim();
    // 兼容直接传 account="adapter:uin"
    if ((!adapter || !uin) && b.account) {
      const parts = String(b.account).split(':');
      adapter = adapter || parts[0] || '';
      uin = uin || parts[1] || '';
    }
    if (!adapter || !/^\d{5,15}$/.test(uin)) {
      return json(res, 400, { ok: false, error: 'adapter 必填，uin 必须是 5~15 位数字' });
    }
    const known = knownAdapterNames();
    if (known.length && !known.includes(adapter)) {
      return json(res, 400, { ok: false, error: '未知适配器: ' + adapter + '（可选: ' + known.join(', ') + '）' });
    }
    const account = adapter + ':' + uin;
    const o = readAccounts();
    const idx = o.accounts.findIndex((a) => a.account === account);
    const def = listAdapters().find((x) => x.name === adapter) || {};
    const next = normalizeAccount({
      account, adapter, uin,
      platform: b.platform || def.platform || 'qq',
      label: b.label || uin,
      enabled: b.enabled !== false,
      remark: b.remark || (idx >= 0 ? o.accounts[idx].remark : ''),
      addedAt: idx >= 0 ? o.accounts[idx].addedAt : Date.now(),
      endpoint: b.endpoint !== undefined ? b.endpoint : (idx >= 0 ? o.accounts[idx].endpoint : ''),
      apiToken: b.apiToken !== undefined ? b.apiToken : (idx >= 0 ? o.accounts[idx].apiToken : ''),
    });
    if (idx >= 0) o.accounts[idx] = next; else o.accounts.push(next);
    writeAccounts(o);
    const ep = accountEndpoint(next);
    return json(res, 200, { ok: true, account: next, endpoint: ep.url, endpointSource: ep.source,
      note: '已登记；账号实际连上后自动显示在设备控制台与岗位调度候选' });
  }

  // DELETE /accounts?account=ros-qq:382740461
  if (p === '/accounts' && m === 'DELETE') {
    const account = String(url.searchParams.get('account') || '').trim();
    if (!account) return json(res, 400, { ok: false, error: 'account 必填' });
    const o = readAccounts();
    const before = o.accounts.length;
    o.accounts = o.accounts.filter((a) => a.account !== account);
    writeAccounts(o);
    // 若该账号正绑定在岗位上，解绑（避免岗位指向不存在的账号）
    const sl = readSlots();
    let changed = false;
    for (const s of sl.slots) if (s.account === account) { s.account = ''; changed = true; }
    if (changed) writeSlots(sl);
    return json(res, 200, { ok: true, removed: before !== o.accounts.length, unboundFromSlots: changed });
  }

  // POST /accounts/toggle {account, enabled}
  if (p === '/accounts/toggle' && m === 'POST') {
    const account = String((body && body.account) || '').trim();
    if (!account) return json(res, 400, { ok: false, error: 'account 必填' });
    const o = readAccounts();
    const a = o.accounts.find((x) => x.account === account);
    if (!a) return json(res, 404, { ok: false, error: '账号未登记' });
    a.enabled = body.enabled !== false;
    writeAccounts(o);
    return json(res, 200, { ok: true, account, enabled: a.enabled });
  }

  return json(res, 404, { ok: false, error: 'unknown accounts api: ' + p });
}

// ---------- 头像同源代理 + 字母头像兜底（移植自 sea2） ----------
function letterAvatarSvg(text) {
  const t = String(text || '?');
  const ch = (t.charAt(0) || '?').replace(/[<>&"]/g, '');
  const qq = t.replace(/\D/g, '');
  const palette = ['#5b8cff', '#7b6bff', '#36d2a0', '#ffb454', '#ff6b6b', '#2dd4bf', '#a78bfa', '#f472b6'];
  let idx = 0;
  for (let i = 0; i < qq.length; i++) idx = (idx + qq.charCodeAt(i)) % palette.length;
  return '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" rx="24" fill="' +
    palette[idx] + '"/><text x="50" y="54" font-size="52" font-family="-apple-system,Segoe UI,sans-serif" font-weight="600" fill="#fff" text-anchor="middle" dominant-baseline="middle">' +
    ch + '</text></svg>';
}

async function avatarApi(req, res, url) {
  const qq = String(url.searchParams.get('qq') || '').trim();
  if (!/^\d{5,12}$/.test(qq)) return json(res, 400, { ok: false, error: 'qq 参数非法' });
  try {
    if (typeof fetch === 'function') {
      const r = await fetch('https://q1.qlogo.cn/g?b=qq&nk=' + qq + '&s=100', { signal: AbortSignal.timeout(5000) });
      if (r.ok) {
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length > 0) {
          res.writeHead(200, { 'Content-Type': r.headers.get('content-type') || 'image/jpeg', 'Cache-Control': 'public, max-age=3600' });
          res.end(buf);
          return;
        }
      }
    }
  } catch (e) { /* qlogo 不可达 → 字母头像 */ }
  res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=3600' });
  res.end(letterAvatarSvg(qq));
}

// ---------- 系统配置（白名单，防误改） ----------------
function BOT_CONFIG_FILE() { return path.join(BOT, process.env.SEAPRO_BOT_CONFIG || 'config.seapro.json'); }
const SYSTEM_FIELDS = [
  { key: 'notify_groups', label: '通知/管理群', path: 'notify_groups', type: 'array' },
  { key: 'printer_default', label: '默认打印机', path: 'printer.default', type: 'text' },
  { key: 'napcat_host', label: 'NapCat/适配器 主机', path: 'napcat_host', type: 'text' },
  { key: 'napcat_port', label: 'NapCat/适配器 端口', path: 'napcat_port', type: 'number' },
  { key: 'napcat_token', label: 'NapCat/适配器 Token', path: 'napcat_token', type: 'password' },
  { key: 'recall_enabled', label: '消息撤回', path: 'recall_enabled', type: 'bool' },
  { key: 'superAdmin', label: '超级管理员 QQ', path: 'superAdmin', type: 'text' },
  { key: 'developer', label: '开发者 QQ', path: 'developer', type: 'text' },
  { key: 'market_git_url', label: '插件市场 Git 地址（clone/pull 来源）', path: 'market_git_url', type: 'text' },
];
function getByPath(o, p) { try { return p.split('.').reduce((a, k) => (a == null ? a : a[k]), o); } catch (e) { return undefined; } }
function setByPath(o, p, v) {
  const parts = p.split('.');
  let cur = o;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = v;
}
function systemConfigFields(cfg) {
  return SYSTEM_FIELDS.map((f) => {
    let v = getByPath(cfg, f.path);
    if (f.type === 'password' && v) v = '******';
    return Object.assign({}, f, { value: v === undefined ? null : v });
  });
}

// ---------------- 插件配置 schema（自动推断，零改造让所有插件可表单化） ----------------
/**
 * 从配置对象推断表单 schema。
 * 规则（够用且不啰嗦）：
 *   number → 数字输入   boolean → 开关   array → 多行（每行一项）
 *   object/null → JSON 编辑器   string → 文本
 * 插件若自带 seapro.schema.json，则以其为准（支持 label/desc/type/options）。
 */
function inferSchema(cfg, declared) {
  if (declared && Array.isArray(declared.fields) && declared.fields.length) {
    return declared.fields.map((f) => ({
      key: f.key,
      label: f.label || f.key,
      type: f.type || guessType(cfg && cfg[f.key], f.default),
      desc: f.desc || '',
      options: f.options || null,
      value: cfg && cfg[f.key] !== undefined ? cfg[f.key] : (f.default !== undefined ? f.default : null),
    }));
  }
  const fields = [];
  for (const k of Object.keys(cfg || {})) {
    fields.push({ key: k, label: k, type: guessType(cfg[k]), desc: '', options: null, value: cfg[k] });
  }
  return fields;
}
function guessType(v, dflt) {
  const x = v !== undefined ? v : dflt;
  if (typeof x === 'number') return 'number';
  if (typeof x === 'boolean') return 'bool';
  if (Array.isArray(x)) return 'array';
  if (x && typeof x === 'object') return 'json';
  return 'text';
}
/** 读插件自带 schema（plugins/<name>/seapro.schema.json 或 package.json 的 seapro.config） */
function declaredSchema(name) {
  const a = readJson(path.join(PLUGINS, name, 'seapro.schema.json'), null);
  if (a) return a;
  const pkg = readJson(path.join(PLUGINS, name, 'package.json'), null);
  if (pkg && pkg.seapro && pkg.seapro.config) return pkg.seapro.config;
  return null;
}

// ---------------- 适配器配置 ----------------
function adapterConfigFile() { return path.join(DATA, 'adapters.json'); }

function listAdapters() {
  const cfg = readJson(path.join(BOT, 'config.json'), {});
  const over = readJson(adapterConfigFile(), {});
  // 适配器 = 接入通道。同一套 OneBot11 协议，不同数据源即可并存：
  //   ros-qq：Rosmontis（Electron hook，功能全但慢）
  //   ncqq  ：NapCat（native hook，快）
  const defs = [
    {
      name: 'ros-qq', label: 'ros qq（Rosmontis 通道）', platform: 'qq', source: 'rosmontis', priority: 10,
      fields: [
        { key: 'ws_port', label: 'WS 监听端口', type: 'number', value: (cfg.adapters && cfg.adapters['ros-qq'] && cfg.adapters['ros-qq'].ws_port) || cfg.ws_port || 9095 },
        { key: 'ws_path', label: 'WS 路径', type: 'text', value: '/api/bot/qqws' },
        { key: 'napcat_host', label: 'Rosmontis 主机', type: 'text', value: cfg.napcat_host || '127.0.0.1' },
        { key: 'napcat_port', label: 'Rosmontis 端口', type: 'number', value: cfg.napcat_port || 23002 },
        { key: 'napcat_token', label: 'Rosmontis Token', type: 'password', value: cfg.napcat_token ? '******' : '' },
      ],
    },
    {
      name: 'ncqq', label: 'ncqq（NapCat 通道）', platform: 'qq', source: 'napcat', priority: 20,
      fields: [
        { key: 'ws_port', label: 'WS 监听端口', type: 'number', value: (cfg.adapters && cfg.adapters['ncqq'] && cfg.adapters['ncqq'].ws_port) || 9096 },
        { key: 'ws_path', label: 'WS 路径', type: 'text', value: '/api/bot/qqws' },
        { key: 'napcat_host', label: 'NapCat 主机', type: 'text', value: '127.0.0.1' },
        { key: 'napcat_port', label: 'NapCat 端口', type: 'number', value: 4000 },
        { key: 'napcat_token', label: 'NapCat Token', type: 'password', value: '' },
      ],
    },
    {
      name: 'ros-qq-sea3', label: 'ros qq 2号岗（Rosmontis sea3）', platform: 'qq', source: 'rosmontis', priority: 20,
      fields: [
        { key: 'ws_port', label: 'WS 监听端口', type: 'number', value: (cfg.adapters && cfg.adapters['ros-qq-sea3'] && cfg.adapters['ros-qq-sea3'].ws_port) || 9096 },
        { key: 'ws_path', label: 'WS 路径', type: 'text', value: '/api/bot/qqws' },
        { key: 'napcat_host', label: 'Rosmontis 主机', type: 'text', value: cfg.napcat_host || '127.0.0.1' },
        { key: 'napcat_port', label: 'Rosmontis 端口', type: 'number', value: 23000 },
        { key: 'napcat_token', label: 'Rosmontis Token', type: 'password', value: '' },
      ],
    },
    {
      name: 'tg', label: 'Telegram', platform: 'tg', source: 'telegram', priority: 30,
      fields: [
        { key: 'enabled', label: '启用', type: 'bool', value: !!(cfg.tg && cfg.tg.enabled) },
        { key: 'token', label: 'Bot Token', type: 'password', value: (cfg.tg && cfg.tg.token) ? '******' : '' },
        { key: 'proxy', label: '代理', type: 'text', value: (cfg.tg && cfg.tg.proxy) || 'socks5h://127.0.0.1:10808' },
      ],
    },
    { name: 'wechat', label: '微信（未实现）', platform: 'wechat', source: 'wechat', priority: 40, fields: [] },
  ];
  return defs.map((d) => {
    const o = over[d.name] || {};
    return Object.assign({}, d, { enabled: o.enabled !== false, config: o.config || {} });
  });
}

// ---------------- 路由 ----------------
async function handleApi(req, res, url, body) {
  const p = url.pathname.replace(/^\/api/, '');
  const m = req.method;

  // 设备控制台（只读，独立实现，不碰生产）
  if (p.startsWith('/device/')) return deviceApi(req, res, url, body, p, m);

  // 岗位（Slot）管理
  // [WL-CARD 2026-12-10] 群白名单设置：写两容器 rosmontis.json 的 groupWhitelist + /reload_config 热重载
  if (p === '/groupwhitelist' && m === 'GET') {
    let cur = "";
    try { cur = String(JSON.parse(fs.readFileSync('/root/sea3-rosmontis/data/config/rosmontis.json', 'utf8')).groupWhitelist || ""); } catch (e) {}
    return json(res, 200, { ok: true, list: cur });
  }
  if (p === '/groupwhitelist' && m === 'POST') {
    const raw = String((body && body.list) || '').trim();
    const items = raw ? raw.split(',').map((s) => s.trim()).filter((s) => /^\d+$/.test(s)) : [];
    if (raw && items.length === 0) return json(res, 400, { ok: false, error: '格式：群号,群号（纯数字逗号分隔），或留空' });
    const val = items.join(',');
    const files = ['/root/seapro/rosmontis/data/config/rosmontis.json', '/root/sea3-rosmontis/data/config/rosmontis.json'];
    const out = [];
    for (const fp of files) {
      try {
        const j = JSON.parse(fs.readFileSync(fp, 'utf8'));
        j.groupWhitelist = val;
        fs.writeFileSync(fp, JSON.stringify(j, null, 2) + '\n');
        const port = fp.indexOf('sea3') >= 0 ? 23000 : 23002;
        const tok = fp.indexOf('sea3') >= 0 ? 'sea3verify-token-20261121' : 'seapro-test-token-20261124';
        const rl = await sh('curl -s -m 8 -X POST http://127.0.0.1:' + port + '/reload_config -H "Authorization: Bearer ' + tok + '" -H "Content-Type: application/json" -d "{}"', 10000);
        out.push(fp.split('/')[2] + ':' + (rl.ok ? 'reloaded' : 'reload-fail'));
      } catch (e) { out.push(fp + ':err ' + e.message); }
    }
    return json(res, 200, { ok: true, list: val, applied: out });
  }
  if (p === '/slots' || p.startsWith('/slots/')) return slotApi(req, res, url, body, p, m);

  // 适配器接入账号管理（每平台多账号）
  if (p === '/accounts' || p === '/accounts/toggle' || p === '/accounts/qr.png') return accountsApi(req, res, url, body, p, m);

  // 头像同源代理
  if (p === '/avatar' && m === 'GET') return avatarApi(req, res, url);

  if (p === '/status' && m === 'GET') {
    const inst = listInstalled();
    const adp = listAdapters();
    const mem = await sh('free -m | awk \'/Mem:/{print $3"/"$2" MB"}\'');
    const disk = await sh('df -h ' + ROOT + ' | tail -1 | awk \'{print $3"/"$2" ("$5")"}\'');
    const botState = readJson(path.join(DATA, 'bot-state.json'), {});
    return json(res, 200, {
      ok: true,
      root: ROOT,
      bot: { state: botState.state || 'unknown', pid: botState.pid || null, uptimeMs: botState.startedAt ? Date.now() - botState.startedAt : 0, version: botState.version || '' },
      counts: { plugins: inst.length, enabledPlugins: inst.filter((x) => x.enabled).length, adapters: adp.length, market: listMarket().length },
      adapters: adp.map((a) => ({ name: a.name, label: a.label, enabled: a.enabled })),
      mem: mem.stdout, disk: disk.stdout,
      ts: Date.now(),
    });
  }

  if (p === '/adapters' && m === 'GET') return json(res, 200, { ok: true, adapters: listAdapters() });

  let mm = p.match(/^\/adapters\/([a-zA-Z0-9_-]+)\/toggle$/);
  if (mm && m === 'POST') {
    const name = mm[1];
    const all = readJson(adapterConfigFile(), {});
    all[name] = Object.assign({}, all[name] || {}, { enabled: body.enabled !== false });
    writeJson(adapterConfigFile(), all);
    return json(res, 200, { ok: true, name, enabled: all[name].enabled, note: '适配器启停需重启 bot 生效' });
  }

  mm = p.match(/^\/adapters\/([a-zA-Z0-9_-]+)\/config$/);
  if (mm && m === 'PUT') {
    const name = mm[1];
    const all = readJson(adapterConfigFile(), {});
    all[name] = Object.assign({}, all[name] || {}, { config: Object.assign({}, (all[name] || {}).config || {}, body.patch || {}) });
    writeJson(adapterConfigFile(), all);
    return json(res, 200, { ok: true, name, note: '配置已保存，重启 bot 生效' });
  }

  if (p === '/plugins' && m === 'GET') return json(res, 200, { ok: true, plugins: listInstalled() });

  mm = p.match(/^\/plugins\/([a-zA-Z0-9_-]+)\/toggle$/);
  if (mm && m === 'POST') {
    const name = mm[1];
    if (!safeName(name)) return json(res, 400, { ok: false, error: '非法插件名' });
    const st = readJson(path.join(DATA, 'plugins-state.json'), {});
    st[name] = Object.assign({}, st[name] || {}, { enabled: body.enabled !== false });
    writeJson(path.join(DATA, 'plugins-state.json'), st);
    // 信号文件：bot 侧 watcher 感知后热加载/卸载
    writeJson(path.join(DATA, '.plugin-signal.json'), { action: body.enabled !== false ? 'enable' : 'disable', name, ts: Date.now() });
    return json(res, 200, { ok: true, name, enabled: st[name].enabled });
  }

  mm = p.match(/^\/plugins\/([a-zA-Z0-9_-]+)$/);
  if (mm && m === 'DELETE') {
    const name = mm[1];
    if (!safeName(name)) return json(res, 400, { ok: false, error: '非法插件名' });
    const src = path.join(PLUGINS, name);
    if (!fs.existsSync(src)) return json(res, 404, { ok: false, error: '未安装' });
    const dst = path.join(REMOVED, name + '-' + Date.now());
    fs.renameSync(src, dst);
    writeJson(path.join(DATA, '.plugin-signal.json'), { action: 'uninstall', name, ts: Date.now() });
    return json(res, 200, { ok: true, name, movedTo: dst });
  }

  mm = p.match(/^\/plugins\/([a-zA-Z0-9_-]+)\/config$/);
  if (mm) {
    const name = mm[1];
    if (!safeName(name)) return json(res, 400, { ok: false, error: '非法插件名' });
    const cfgPath = path.join(DATA, 'plugin-config', name + '.json');
    const plugCfg = path.join(PLUGINS, name, 'config.json');
    if (m === 'GET') {
      const cfg = readJson(cfgPath, null) || readJson(plugCfg, {});
      // 同时返回 schema：前端据此渲染表单（插件自带 schema 优先，否则自动推断）
      return json(res, 200, { ok: true, name, config: cfg, schema: inferSchema(cfg, declaredSchema(name)) });
    }
    if (m === 'PUT') {
      // 兼容两种提交形态：{config:{...}} 整体覆盖 / {fields:{k:v}} 表单扁平
      const next = (body && body.config) ? body.config : (body && body.fields) || {};
      writeJson(cfgPath, next);
      writeJson(path.join(DATA, '.plugin-signal.json'), { action: 'reload', name, ts: Date.now() });
      return json(res, 200, { ok: true, name, note: '配置已保存并触发插件重载' });
    }
  }

  // ---------- 插件市场：从 Git 仓库同步 ----------
  if (p === '/market/git-sync' && m === 'POST') {
    const cfg = readJson(BOT_CONFIG_FILE(), {});
    const url = ((body && body.url) || cfg.market_git_url || '').trim();
    if (!url) return json(res, 400, { ok: false, error: '未配置插件市场 Git 地址（系统配置 market_git_url，或请求体传 url）' });
    const repo = path.join(DATA, 'market-repo');
    let out = '';
    if (!fs.existsSync(path.join(repo, '.git'))) {
      const r = await sh('git clone --depth 1 ' + JSON.stringify(url) + ' ' + JSON.stringify(repo) + ' 2>&1', 180000);
      out = r.stdout || r.stderr;
      if (!r.ok) return json(res, 500, { ok: false, error: 'clone 失败', output: out.slice(-1200) });
    } else {
      const r = await sh('cd ' + JSON.stringify(repo) + ' && git pull --ff-only 2>&1', 180000);
      out = r.stdout || r.stderr;
      if (!r.ok) return json(res, 500, { ok: false, error: 'pull 失败', output: out.slice(-1200) });
    }
    // 扫描：含 index.js 的子目录 = 一个插件包；登记到市场并复制包体，供一键安装
    const installed = new Set(listInstalled().map((x) => x.name));
    let imported = 0;
    const names = [];
    try {
      for (const d of fs.readdirSync(repo, { withFileTypes: true })) {
        if (!d.isDirectory() || d.name.startsWith('.')) continue;
        const dir = path.join(repo, d.name);
        if (!fs.existsSync(path.join(dir, 'index.js'))) continue;
        const man = pluginManifest(dir);
        writeJson(path.join(MARKET, man.name + '.json'), {
          name: man.name, version: man.version || '', desc: man.desc || '',
          source: 'git:' + url, author: 'git', installed: installed.has(man.name), updatedAt: Date.now(),
        });
        // 复制包体到 market/<name>/，让「一键安装」可用
        try {
          const dst = path.join(MARKET, man.name);
          fs.rmSync(dst, { recursive: true, force: true });
          fs.cpSync(dir, dst, { recursive: true });
        } catch (e) { /* 复制失败不阻断登记 */ }
        imported++;
        names.push(man.name);
      }
    } catch (e) { /* 扫描失败返回已导入数 */ }
    return json(res, 200, { ok: true, imported, plugins: names, repo, output: out.slice(-800) });
  }

  if (p === '/market' && m === 'GET') return json(res, 200, { ok: true, market: listMarket() });

  mm = p.match(/^\/market\/([a-zA-Z0-9_-]+)\/install$/);
  if (mm && m === 'POST') {
    const name = mm[1];
    if (!safeName(name)) return json(res, 400, { ok: false, error: '非法插件名' });
    const man = readJson(path.join(MARKET, name + '.json'), null);
    if (!man) return json(res, 404, { ok: false, error: '市场中无此插件' });
    // 源目录：market/<name>/ 或 man.source 指向的本地目录
    const srcDir = path.join(MARKET, name);
    if (!fs.existsSync(srcDir)) return json(res, 400, { ok: false, error: '插件包缺失（需先把插件包放到 data/market/' + name + '/）' });
    const dst = path.join(PLUGINS, name);
    if (fs.existsSync(dst)) return json(res, 409, { ok: false, error: '已安装' });
    fs.cpSync(srcDir, dst, { recursive: true });
    writeJson(path.join(DATA, '.plugin-signal.json'), { action: 'install', name, ts: Date.now() });
    return json(res, 200, { ok: true, name, note: '已安装，bot 侧热加载中' });
  }

  // ---------- 插件分发（远程加载器的服务端，源为独立 data/plugins-dist） ----------
  if (p === '/plugins-dist/index.json' && m === 'GET') {
    const list = [];
    for (const name of distPlugins()) {
      const f = path.join(DIST, name, 'index.js');
      if (!fs.existsSync(f)) continue;
      const code = fs.readFileSync(f, 'utf8');
      const man = pluginManifest(path.join(DIST, name));
      // 列出插件目录内的 js/json（插件常有同目录子模块，只传 index.js 会导致 Cannot find module）
      let files = ['index.js'];
      try {
        files = fs.readdirSync(path.join(DIST, name)).filter((f) => /\.(js|json)$/.test(f) && !f.endsWith('.bak'));
      } catch (e) {}
      list.push({ name, version: man.version || '', desc: man.desc || '', size: Buffer.byteLength(code), hash: sha256(code), files });
    }
    return json(res, 200, { ok: true, plugins: list, source: 'dist', ts: Date.now() });
  }
  // 插件基类（所有插件 require('../base-plugin.js')，必须随分发一起给）
  if (p === '/plugins-dist/_base.js' && m === 'GET') {
    let f = path.join(DIST, '_base.js');
    if (!fs.existsSync(f)) { publishToDist(); f = path.join(DIST, '_base.js'); }
    if (!fs.existsSync(f)) return json(res, 404, { ok: false, error: 'base-plugin.js 未发布' });
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(fs.readFileSync(f));
  }
  // 手动发布：把 bot/plugins 快照到独立分发目录
  if (p === '/plugins-dist/publish' && m === 'POST') {
    const n = publishToDist();
    return json(res, 200, { ok: true, published: n, dir: DIST });
  }
  // 单文件下载：/plugins-dist/<name>/<file>（支持子模块）
  let mfile = p.match(/^\/plugins-dist\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+\.(?:js|json))$/);
  if (mfile && m === 'GET') {
    const name = mfile[1], file = mfile[2];
    if (!safeName(name) || file.includes('..')) return json(res, 400, { ok: false, error: '非法路径' });
    const base = path.join(DIST, name);
    const f = path.join(base, file);
    if (!f.startsWith(base)) return json(res, 400, { ok: false, error: '越界' });
    if (!fs.existsSync(f)) return json(res, 404, { ok: false, error: 'not found' });
    res.writeHead(200, { 'Content-Type': file.endsWith('.json') ? 'application/json; charset=utf-8' : 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(fs.readFileSync(f));
  }
  let mdist = p.match(/^\/plugins-dist\/([a-zA-Z0-9_-]+)\.js$/);
  if (mdist && m === 'GET') {
    const name = mdist[1];
    if (!safeName(name)) return json(res, 400, { ok: false, error: '非法插件名' });
    const f = path.join(DIST, name, 'index.js');
    if (!fs.existsSync(f)) return json(res, 404, { ok: false, error: 'not found in dist' });
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(fs.readFileSync(f));
  }

  // [SEAPRO-AUTORESTART 2026-12-08] 定时优雅重启：重置 QQ 自动退出计时器，达到长期在线。
  // mode=process(默认): 容器内 TERM QQ 主进程 → [SEAPRO-QQ-GUARD] 守护循环自动拉起，保留登录态/IP/端口，免扫码。
  // mode=container:     docker stop -t 60 && docker start（与手动重启按钮同款）。
  if (p === '/system/autorestart' && m === 'GET') {
    const cfg = loadAutoRestart();
    return json(res, 200, { ok: true, config: cfg, serverNow: Date.now() });
  }
  if (p === '/system/autorestart' && m === 'POST') {
    const cfg = loadAutoRestart();
    if (body && typeof body.enabled === 'boolean') cfg.enabled = body.enabled;
    if (body && (body.mode === 'process' || body.mode === 'container')) cfg.mode = body.mode;
    if (body && ['seapro', 'sea3'].indexOf(body.target) >= 0) cfg.target = body.target;
    if (body && body.intervalMin) cfg.intervalMin = Math.max(5, Math.min(10080, Number(body.intervalMin) || 360));
    if (body && typeof body.resetNext === 'boolean' && body.resetNext) cfg.nextAt = 0;
    cfg.nextAt = cfg.enabled ? (Date.now() + cfg.intervalMin * 60 * 1000) : 0;
    saveAutoRestart(cfg);
    return json(res, 200, { ok: true, config: cfg });
  }
  // [SEAPRO-RISKGUARD-CARD] 代理读取风控监控 state（ros-riskguard 后端保持不动）
  if (p === '/system/riskguard/state' && m === 'GET') {
    const st = readJson('/root/seapro/riskguard/state.json', null);
    return json(res, 200, { ok: !!st, state: st });
  }

  // [2026-12-01] 容器运维：重启 / 换指纹（seapro 控制台主平台，target=seapro|sea3）
  if (p === '/system/container/restart' && m === 'POST') {
    const t = String((body && body.target) || 'seapro');
    const cname = t === 'sea3' ? 'sea3-rosmontis' : 'seapro-rosmontis';
    const r = await sh('docker stop -t 60 ' + cname + ' 2>&1 && docker start ' + cname + ' 2>&1', 150000);
    return json(res, r.ok ? 200 : 500, { ok: r.ok, target: t, output: r.stdout || r.stderr, msg: cname + ' 已重启' });
  }
  if (p === '/system/container/refingerprint' && m === 'POST') {
    const t = String((body && body.target) || 'seapro');
    const target = t === 'sea3' ? 'sea3' : 'seapro';  // 白名单，防注入
    const dry = !!(body && body.dry_run === true);
    const args = ['/root/sea2/napcat/refingerprint.py', target].concat(dry ? ['--dry-run'] : []);
    // 重建容器+重启约 60-90s，给 150s
    const r = await sh('python3 ' + args.map((x) => JSON.stringify(x)).join(' ') + ' 2>&1', 150000);
    let j = {};
    try {
      const lines = (r.stdout || '').split('\n').filter((x) => x.trim().startsWith('{'));
      j = JSON.parse(lines[lines.length - 1] || '{}');
    } catch (e) { j = {}; }
    if (!j.ok && !j.error) j.error = (r.stdout || r.stderr || '换指纹失败').slice(-300);
    return json(res, j.ok ? 200 : (j.cooling ? 429 : 500), j);
  }

  if (p === '/system/restart-bot' && m === 'POST') {
    const r = await sh('pm2 restart seapro-bot --update-env 2>&1', 40000);
    return json(res, r.ok ? 200 : 500, { ok: r.ok, output: r.stdout || r.stderr });
  }

  if (p === '/system/backup' && m === 'POST') {
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const out = path.join(ROOT, 'backup', 'seapro-' + ts + '.tar.gz');
    const r = await sh('tar czf ' + JSON.stringify(out) + ' -C ' + JSON.stringify(ROOT) + ' data bot/plugins bot/config.json 2>&1', 120000);
    return json(res, r.ok ? 200 : 500, { ok: r.ok, file: out, output: r.stdout || r.stderr });
  }

  if (p === '/system/git-sync' && m === 'POST') {
    const r1 = await sh('cd ' + JSON.stringify(ROOT) + ' && git rev-parse --git-dir 2>&1');
    if (!r1.ok) return json(res, 400, { ok: false, error: 'seapro 尚未初始化为 git 仓库', output: r1.stdout + r1.stderr });
    const r2 = await sh('cd ' + JSON.stringify(ROOT) + ' && git add -A && git commit -m "chore(seapro): auto sync ' + new Date().toISOString() + '" 2>&1', 60000);
    const r3 = await sh('cd ' + JSON.stringify(ROOT) + ' && git push 2>&1', 120000);
    return json(res, 200, { ok: r3.ok, commit: r2.stdout || r2.stderr, push: r3.stdout || r3.stderr });
  }

  // ---------- 系统配置（bot 主配置可视化，白名单字段，防误改） ----------
  if (p === '/system/config' && m === 'GET') {
    return json(res, 200, { ok: true, groups: systemConfigFields(readJson(BOT_CONFIG_FILE(), {})) });
  }
  if (p === '/system/config' && m === 'PUT') {
    const patch = (body && body.fields) || {};
    const cur = readJson(BOT_CONFIG_FILE(), {});
    const bak = BOT_CONFIG_FILE() + '.bak-admin-' + new Date().toISOString().replace(/[:.]/g, '-');
    try { fs.copyFileSync(BOT_CONFIG_FILE(), bak); } catch (e) { return json(res, 500, { ok: false, error: '备份失败: ' + e.message }); }
    for (const f of systemConfigFields(cur)) {
      if (!(f.key in patch)) continue;
      let v = patch[f.key];
      if (f.type === 'password' && v === '******') continue;   // 未改动则跳过，避免把脱敏值写回
      if (f.type === 'number') v = v === '' || v === null ? null : Number(v);
      else if (f.type === 'bool') v = !!v;
      else if (f.type === 'array') v = Array.isArray(v) ? v : String(v || '').split('\n').map((x) => x.trim()).filter(Boolean);
      setByPath(cur, f.path, v);
    }
    writeJson(BOT_CONFIG_FILE(), cur);
    return json(res, 200, { ok: true, backup: bak, note: '已保存，重启 bot 生效' });
  }

  // [2026-12-02] 统一日志 API：实时tail + 级别过滤 + 配置 + 文件列表
  if (p === '/system/logs/tail' && m === 'GET') {
    const n = Number(url.searchParams.get('n') || 100);
    const level = String(url.searchParams.get('level') || '').trim();
    const lines = _appLogger ? _appLogger.tail(n, level) : [];
    return json(res, 200, { ok: true, lines, count: lines.length, at: Date.now() });
  }
  if (p === '/system/logs/config' && m === 'GET') {
    return json(res, 200, { ok: true, config: _appLogger ? _appLogger.getConfig() : null });
  }
  if (p === '/system/logs/config' && m === 'POST') {
    if (!_appLogger) return json(res, 500, { ok: false, error: '日志模块不可用' });
    const patch = {};
    if (body && body.level != null) patch.level = String(body.level);
    if (body && body.retentionDays != null) patch.retentionDays = Number(body.retentionDays);
    if (body && body.maxSizeMB != null) patch.maxSizeMB = Number(body.maxSizeMB);
    if (body && body.consoleMirror != null) patch.consoleMirror = !!body.consoleMirror;
    const r = _appLogger.setConfig(patch);
    if (r.ok) _appLogger.reloadConfig();
    return json(res, r.ok ? 200 : 500, r);
  }
  if (p === '/system/logs/files' && m === 'GET') {
    return json(res, 200, { ok: true, files: _appLogger ? _appLogger.listFiles() : [] });
  }
  if (p === '/system/logs' && m === 'GET') {
    const n = Number(url.searchParams.get('lines') || 100);
    const lines = _appLogger ? _appLogger.tail(n, '') : [];
    return json(res, 200, { ok: true, file: 'app.log', text: lines.join('\n'), lines });
  }

  return json(res, 404, { ok: false, error: 'unknown api: ' + p });
}


// ---------------- [SEAPRO-AUTORESTART] 定时优雅重启调度器 ----------------
const AUTORESTART_FILE = path.join(DATA, 'autorestart.json');
const _arRuntime = { busy: false };
function loadAutoRestart() {
  return readJson(AUTORESTART_FILE, { enabled: false, mode: 'process', intervalMin: 360, target: 'seapro', nextAt: 0, lastRun: 0, lastResult: '' });
}
function saveAutoRestart(o) { writeJson(AUTORESTART_FILE, o); }
// [AUTORESTART v2] 旧版三处瑕疵(2026-12-08 生产实锤)：① 进程级自己 pkill -f '/opt/QQ/qq' 把主进程+全部子进程同时 TERM，
// 与守护拉起形成竞态(EADDRINUSE / rc=133 SIGTRAP)；② "OK" 只看命令退出码，QQ 没上线也算成功；③ 无失败补偿。
// v2：只 TERM 主进程(子进程清理由容器内 [SEAPRO-QQ-GUARD v2] 等退出+等端口释放后负责)；结果以 /ready 实际在线为准；
//     失败自动补偿：手动快登 -> 再 TERM 一次让守护走完整"清理->拉起->看护"。
const AR_ENDPOINTS = {
  seapro: { cname: 'seapro-rosmontis', port: 23002, token: 'seapro-test-token-20261124' },
  sea3: { cname: 'sea3-rosmontis', port: 23000, token: 'sea3verify-token-20261121' },
};
const AR_ONLINE_RE = /"online"\s*:\s*true/;
const _arSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function _arEp(cfg) { return AR_ENDPOINTS[cfg.target] || AR_ENDPOINTS.seapro; }
// 先确认旧实例已下线：TERM 发出后到进程真正退出有约 2s 窗口，期间 /ready 仍是旧实例的 online:true(生产实测)，
// 不先等离线就会把残留状态误判为"重启成功"(实测误记 1s/online:0s)。返回 'offline:<秒>' 或 'still-online'
async function _arWaitOffline(cfg, maxMs) {
  const ep = _arEp(cfg); const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    const r = await sh("curl -s -m 5 http://127.0.0.1:" + ep.port + "/ready -H 'Authorization: Bearer " + ep.token + "'", 15000);
    if (!AR_ONLINE_RE.test(String(r.stdout || ''))) return 'offline:' + Math.round((Date.now() - t0) / 1000) + 's';
    await _arSleep(1000);
  }
  return 'still-online';
}
// 以实际在线为准轮询 /ready：返回 'online:<秒>' 或 'offline'
async function _arWaitOnline(cfg, maxMs) {
  const ep = _arEp(cfg); const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    const r = await sh("curl -s -m 5 http://127.0.0.1:" + ep.port + "/ready -H 'Authorization: Bearer " + ep.token + "'", 15000);
    if (AR_ONLINE_RE.test(String(r.stdout || ''))) return 'online:' + Math.round((Date.now() - t0) / 1000) + 's';
    await _arSleep(5000);
  }
  return 'offline';
}
// 注意：/quick_login 无参时默认 force=true，在线态调用等于强制重登 —— 只允许在离线时调用，且显式带参
async function _arManualQuickLogin(cfg) {
  const ep = _arEp(cfg);
  const r = await sh("curl -s -m 25 -X POST http://127.0.0.1:" + ep.port + "/quick_login -H 'Authorization: Bearer " + ep.token +
    "' -H 'Content-Type: application/json' -d '{\"force\":true}'", 35000);
  return String(r.stdout || r.stderr || '').slice(0, 200);
}
async function _arTermMain(cfg) {
  const ep = _arEp(cfg);
  return await sh("docker exec " + ep.cname + " bash -c \"pkill -TERM -f '^/opt/QQ/qq --no-sandbox' || true\"", 30000);
}
async function runAutoRestartOnce() {
  const cfg = loadAutoRestart();
  if (!cfg.enabled || _arRuntime.busy) return;
  const startedAt = Date.now();
  if (cfg.nextAt && startedAt < cfg.nextAt) return;
  _arRuntime.busy = true;
  const ep = _arEp(cfg);
  const steps = [];
  let result = 'FAIL';
  try {
    if (cfg.mode === 'container') {
      const r = await sh('docker stop -t 60 ' + ep.cname + ' 2>&1 && docker start ' + ep.cname + ' 2>&1', 150000);
      steps.push('restart:' + (r.ok ? 'ok' : 'err'));
    } else {
      await _arTermMain(cfg);
      steps.push('term-main');
    }
    // 必须先看到离线，再等重新上线；TERM 未生效则补发一次
    let off = await _arWaitOffline(cfg, 30000);
    if (off === 'still-online' && cfg.mode !== 'container') {
      await _arTermMain(cfg); steps.push('term-main(again)'); off = await _arWaitOffline(cfg, 30000);
    }
    steps.push(off);
    let res = 'offline';
    if (off !== 'still-online') res = await _arWaitOnline(cfg, 150000);
    steps.push(res);
    if (res === 'offline') {
      // 补偿1：手动快登一次(容器内看护通常已先行，这里是第二层)
      const q = await _arManualQuickLogin(cfg);
      steps.push('quicklogin:' + (AR_ONLINE_RE.test(q) ? 'ok' : q.replace(/\s+/g, ' ').slice(0, 80)));
      res = await _arWaitOnline(cfg, 45000);
      steps.push(res);
    }
    if (res === 'offline' && cfg.mode !== 'container') {
      // 补偿2：再 TERM 一次主进程，让守护走"清理->拉起->看护"完整流程
      await _arTermMain(cfg);
      steps.push('term-main#2');
      res = await _arWaitOnline(cfg, 150000);
      steps.push(res);
    }
    result = res === 'offline' ? 'FAIL' : 'OK';
  } catch (e) {
    steps.push('exc:' + String(e && e.message || e).slice(0, 80));
  }
  const fresh = loadAutoRestart();
  fresh.lastRun = startedAt;
  fresh.lastResult = result + ' ' + new Date().toLocaleString('zh-CN', { hour12: false }) + ' ' + fresh.mode + ' ' +
    Math.round((Date.now() - startedAt) / 1000) + 's [' + steps.join(' | ') + ']';
  fresh.nextAt = Date.now() + (Number(fresh.intervalMin) || 360) * 60 * 1000;
  saveAutoRestart(fresh);
  _arRuntime.busy = false;
  console.log('[AutoRestart] ' + fresh.lastResult);
}
setInterval(() => { runAutoRestartOnce().catch(() => { _arRuntime.busy = false; }); }, 30000);

// ---------------- 静态 ----------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const p = url.pathname;
  res.req = req;   // 供 json() 判断 Accept-Encoding 做 gzip

  if (p.startsWith('/api/')) {
    if (TOKEN) {
      const got = String(req.headers['x-admin-token'] || url.searchParams.get('token') || '');
      if (got !== TOKEN) return json(res, 401, { ok: false, error: '需要 x-admin-token' });
    }
    try {
      const body = (req.method === 'POST' || req.method === 'PUT') ? await readBody(req) : {};
      return await handleApi(req, res, url, body);
    } catch (e) {
      return json(res, 500, { ok: false, error: String(e && e.message || e) });
    }
  }

  // 静态
  let fp = p === '/' ? '/index.html' : p;
  fp = path.join(PUB, path.normalize(fp).replace(/^([/\\])+/, ''));
  if (!fp.startsWith(PUB)) { res.writeHead(403); return res.end('forbidden'); }
  try {
    const buf = fs.readFileSync(fp);
    const type = MIME[path.extname(fp)] || 'application/octet-stream';
    // 性能：文本类静态资源 > 1KB 且客户端支持 gzip 时压缩（index.html 51KB→约12KB，弱网首屏显著提速）
    const ae = String(req.headers['accept-encoding'] || '');
    if (buf.length > 1024 && /\bgzip\b/i.test(ae) && /^(text\/|application\/(javascript|json))/.test(type)) {
      try {
        const gz = zlib.gzipSync(buf);
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store',
          'Content-Encoding': 'gzip', 'Content-Length': gz.length, 'Vary': 'Accept-Encoding' });
        return res.end(gz);
      } catch (e) { /* 回退明文 */ }
    }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Content-Length': buf.length });
    res.end(buf);
  } catch (e) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404');
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('[seapro-admin] 管理后台已启动: http://0.0.0.0:' + PORT + (TOKEN ? ' (需 x-admin-token)' : ' (未设 token！)'));
});
