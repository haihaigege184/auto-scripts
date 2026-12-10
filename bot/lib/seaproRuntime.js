'use strict';
/**
 * seaproRuntime.js —— seapro 运行时装配（旁路挂载，不改 bot 主流程）
 *
 * 设计原则：**不接管** 现有 adapter 的收发，只在旁边挂三样东西 + 做状态回写。
 *   - 这样即使 seapro 模块出问题，bot 原有收发完全不受影响（fail-safe）
 *   - 后续要切到 router 统一出口时，插件逐个 opt-in 即可
 *
 * 做四件事：
 *  1) 把已创建的 adapter 实例登记进 AdapterRegistry（供 Web 后台展示/开关）
 *  2) 挂 Router（出站统一出口，插件可调 global.sea1.router.send）
 *  3) 挂 Arbitrator（消息级去重）
 *  4) 状态回写三份文件：
 *       data/bot-state.json      bot 存活/pid/版本（Web 总览）
 *       data/plugins-state.json  插件加载结果（Web 插件列表）
 *       data/market/<name>.json  加载成功的插件自动入市（用户核心需求）
 *  5) 监听 data/.plugin-signal.json：Web 后台点"启用/禁用/卸载/改配置"后热生效
 */
const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.resolve(__dirname, '..', '..');       // /root/seapro
const DATA = path.join(ROOT, 'data');
const MARKET = path.join(DATA, 'market');
const PLUGINS = path.join(ROOT, 'bot', 'plugins');

function readJson(p, dflt) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return dflt; } }
function writeJson(p, o) {
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = p + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(o, null, 2));
    fs.renameSync(tmp, p);
  } catch (e) { /* 状态回写失败不影响 bot */ }
}

/**
 * @param {object} ctx
 *   - pluginManager  已初始化的 PluginManager
 *   - adapters       [{name, label, platform, priority, instance}]
 *   - config         bot config（读版本号等）
 *   - log            function
 */
function attach(ctx) {
  const c = ctx || {};
  const log = typeof c.log === 'function' ? c.log : function (m) { console.log('[seapro] ' + m); };
  const startedAt = Date.now();

  const { AdapterRegistry } = require('./adapterRegistry');
  const { Router } = require('./router');
  const { Arbitrator } = require('./arbitrator');

  const registry = new AdapterRegistry({ configFile: path.join(DATA, 'adapters.json'), logger: log });
  for (const a of (c.adapters || [])) {
    if (!a || !a.instance) continue;
    registry.register(a.name, {
      label: a.label, platform: a.platform, priority: a.priority,
      enabled: true,
      factory: () => a.instance,          // 已创建实例，直接复用
      config: a.instance.config || {},
    });
    // 直接标记 running（实例已在跑，不走 start 流程避免重复 connect）
    const e = registry.get(a.name);
    if (e) { e.instance = a.instance; e.status = 'running'; e.startedAt = startedAt; }
  }

  const router = new Router({ registry, defaultPlatform: 'qq', logger: log });
  const arbitrator = new Arbitrator({ ttlMs: 10000, logger: log });

  // 挂到全局（插件可 opt-in 使用；保留 global.sea1.adapter 旧引用不变）
  global.sea1 = global.sea1 || {};
  global.sea1.seapro = { registry, router, arbitrator, root: ROOT };
  log('runtime 已挂载（adapters=' + registry.list().length + '）');

  // ---- 岗位调度（1号岗优先，故障顺位，手动可切）----
  let slotRegistry = null;
  let slotScheduler = null;
  try {
    const { SlotRegistry } = require('./slotRegistry');
    const { SlotScheduler } = require('./slotScheduler');
    slotRegistry = new SlotRegistry({ file: path.join(DATA, 'slots.json'), logger: log });
    // 在线判据（2026-11-30 修正）：selfIds 只说明 OneBot 通道连着（QQ 进程活着），
    // 账号掉线后 selfIds 仍可能有值 → 会"幽灵在岗"（调度认为在岗、群消息放行但发不出、也不回退）。
    // 因此必须叠加容器 get_status.online 校验：以 selfIds 取 uin，再用 get_status.online 确认真实在线。
    const _onlineCache = {};
    const collectSelfIds = function () {
      const out = {};
      for (const e of registry.entries.values()) {
        if (e.status !== 'running' || !e.instance) continue;
        const cl = e.instance.clients;
        if (!cl || typeof cl.values !== 'function') continue;
        const ids = [];
        for (const ws of cl.values()) {
          if (ws && ws.selfId && ws.readyState === 1) ids.push(String(ws.selfId));
        }
        if (ids.length) out[e.name] = ids;
      }
      return out;
    };
    const probeQqOnline = function (host, port, token, timeoutMs) {
      return new Promise((resolve) => {
        try {
          const body = '{}';
          const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
          if (token) headers.Authorization = 'Bearer ' + token;
          const req = http.request({ host, port, path: '/get_status', method: 'POST', timeout: timeoutMs || 5000, headers }, (res) => {
            let buf = '';
            res.on('data', (c) => { buf += c; if (buf.length > 1048576) req.destroy(); });
            res.on('end', () => {
              try { const j = JSON.parse(buf); resolve(!!(j && j.data && j.data.online === true)); }
              catch (e) { resolve(false); }
            });
          });
          req.on('timeout', () => { try { req.destroy(); } catch (e) { } resolve(false); });
          req.on('error', () => resolve(false));
          req.write(body); req.end();
        } catch (e) { resolve(false); }
      });
    };
    const refreshOnlineCache = async function () {
      // [PROBE-FIX 2026-12-02] 候选账号以 accounts.json 为准，不再依赖 WS 是否上报过 self_id。
      // 根因：主号反向WS曾出现"哑连接"(连上但不再上报带self_id的消息)→collectSelfIds 不含主号
      // → bot 判主号离线→调度器 failover 把主号切回铁柱→"主号登录了却无应答"。
      // 新逻辑：accounts.json 里每个账号一律直接 get_status.online 探活(与web侧口径一致)，
      // 该账号只要协议层在线即算在线，与WS身份上报解耦(WS仅用于展示selfIds，不影响判活)。
      const map = {};
      let accList = [];
      try {
        const aj = JSON.parse(fs.readFileSync(path.join(DATA, 'accounts.json'), 'utf8'));
        accList = Array.isArray(aj.accounts) ? aj.accounts : [];
      } catch (e) {}
      // 各适配器默认 endpoint（账号未填 endpoint 时兜底，与 web/server.js ADAPTER_DEFAULTS 一致）
      const adapterDefaults = {};
      try {
        for (const e of registry.entries.values()) {
          const cfg = (e && ((e.instance && e.instance.config) || e.config)) || {};
          adapterDefaults[e.name] = {
            host: cfg.napcat_host || '127.0.0.1',
            port: Number(cfg.napcat_port) || null,
            token: cfg.napcat_token || '',
          };
        }
      } catch (e) {}
      const FALLBACK = {
        'ros-qq': { host: '127.0.0.1', port: 23002, token: 'seapro-test-token-20261124' },
        'ncqq':   { host: '127.0.0.1', port: 23002, token: 'seapro-test-token-20261124' },
        'sea3':   { host: '127.0.0.1', port: 23000, token: 'sea3verify-token-20261121' },
      };
      await Promise.all(accList.filter((a) => a && a.enabled !== false).map(async (a) => {
        const full = String(a.account || ((a.adapter || '') + ':' + (a.uin || '')));
        const cut = full.indexOf(':');
        const name = cut > 0 ? full.slice(0, cut) : String(a.adapter || 'ros-qq');
        const def = adapterDefaults[name] || FALLBACK[name] || (name.indexOf('sea3') === 0 ? FALLBACK.sea3 : FALLBACK['ros-qq']);
        let host = def.host, port = def.port, token = def.token;
        const ep = String((a.endpoint || '').trim().replace(/\/+$/, ''));
        if (ep) {
          const m = /^https?:\/\/([^:\/]+)(?::(\d+))?/.exec(ep);
          if (m) { host = m[1]; if (m[2]) port = Number(m[2]); }
          if (a.apiToken) token = String(a.apiToken);
        }
        if (!port) { return; }
        const on = await probeQqOnline(host, port, token, 5000);
        if (on) map[full] = true;
        // on=false → 不加入 → 判离线（真实掉线仍会被剔除，不引入幽灵在线）
      }));
      for (const k of Object.keys(_onlineCache)) delete _onlineCache[k];
      Object.assign(_onlineCache, map);
    };
    const probeOnline = function () { return _onlineCache; };
    refreshOnlineCache().catch(() => { });
    const onlineTimer = setInterval(() => { refreshOnlineCache().catch(() => { }); }, 10000);
    if (onlineTimer.unref) onlineTimer.unref();
    slotScheduler = new SlotScheduler({
      registry: slotRegistry,
      probeOnline: probeOnline,
      logger: log,
      manualHoldMs: Number(process.env.SEAPRO_SLOT_MANUAL_HOLD_MS) || 5 * 60 * 1000,
      // [DUTY-ANNOUNCE] 换岗播报：由新在岗号私发管理员 + 推送通知群
      // 可靠送达（海哥 2026-12-01）：立即首发；切岗瞬间在岗连接未就绪(wsSend reject)时退避重试，
      // 成功送达一次即停，绝不刷屏；只有真正 reject(根本没发出去)才重试，resolve(含timeout)视为已尽力。
      onDutyChange: function (ev) {
        try { _startKeepalive('duty'); } catch (e) { }   // [KEEPALIVE] 切岗即开窗，覆盖"新上岗首条"场景
        // [PREHEAT-BY-ANNOUNCE] 预热已改由"切岗通知"承担：web 切岗时 server.js announceDutyChange
        // 会用新在岗账号真发一条群/管理员消息，消耗掉首个 sendMsg 的 7-16s 初始化。
        // 原 get_group_member_list 预热实测无效（缓存命中不触发 sendMsg 冷启动），已移除避免干扰。
        // [NO-DOUBLE-ANNOUNCE] Web控制台切岗已由 web/server.js announceDutyChange 用新在岗账号直发；
        // bot侧再发会走 dutyRouter（切岗瞬间可能命中旧号）→"主号上岗却铁柱播报"。web触发此处跳过，
        // 仅 failover/elect/manual 由 bot 兜底播报，确保单一来源、账号正确。
        if (ev.reason === 'web') return;
        // [NOTIFY-REALUIN 2026-12-10] 在岗显示内核实时 QQ 号(经 dutyRouter.target().uin)，
        // 不再显示预置 account key(ros-qq:2223932380)误导。
        let _dutyLabel = ev.account || ('岗位' + ev.slotId);
        try {
          const _dt = require('./dutyRouter.js').target();
          if (_dt && _dt.uin) _dutyLabel = String(_dt.uin) + '（' + (ev.slotId ? ev.slotId + '号岗' : '在岗') + '）';
        } catch (_e) {}
        const msg = '🔔 已换岗，现在由我提供服务\n· 在岗：' + _dutyLabel +
          '\n· 时间：' + new Date(ev.at).toLocaleString('zh-CN', { hour12: false }) +
          '\n· 触发：' + ({ manual: '手动切换', web: '控制台切换', failover: '故障顺位', elect: '自动选举' }[ev.reason] || ev.reason);
        // [DUTY-PREHEAT-HTTP 2026-12-06] 根治 elect/failover 换岗首条 8 秒：
        // 旧逻辑用 ad.send() 走 WS，切岗瞬间 WS 未就绪→reject→[NO-LOOP] 只发一次就放弃→播报没发出=预热落空，
        // 用户首条命令撞新版 enterOrExitAio 会话切换 IPC(15s超时降级Tier2)→冷启动 8~10s。
        // 改为：直连在岗 endpoint 的 /send_group_msg（HTTP 通道，不依赖 WS），带退避重试直到成功发一条，
        // 成功即停（播报本就要发，零额外刷群）；只发第一个通知群，避免多群+私聊切换 AIO peer。
        var _http = require('http');
        var _dr = require('./dutyRouter.js');
        var _groups = (c.config && Array.isArray(c.config.notify_groups) ? c.config.notify_groups : []).map(String);
        var _done = false, _tries = 0;
        var _MAX = 20;   // 1.5s 一次，最多 30s，覆盖 QQ 重连窗口
        function _preheatFire() {
          if (_done) return;
          _tries++;
          var _t = null;
          try { _t = _dr.target(); } catch (e) {}
          // 只认在岗 endpoint；切岗瞬间 target() 可能仍是旧号→本轮跳过等下轮（文件 mtime 检测会刷新）
          if (!_t || !_t.endpoint || !_t.endpoint.port || !_groups.length) {
            if (_tries >= _MAX) { _done = true; log('[DutyPreheatHTTP] 无在岗endpoint/群，放弃（' + (ev.account || ev.slotId) + '）', 'WARN'); return; }
            setTimeout(_preheatFire, 1500); return;
          }
          var _gid = Number(_groups[0]);
          var _body = Buffer.from(JSON.stringify({ group_id: _gid, message: msg }), 'utf8');
          var _headers = { 'Content-Type': 'application/json', 'Content-Length': _body.length };
          if (_t.endpoint.token) _headers['Authorization'] = 'Bearer ' + _t.endpoint.token;
          var _req = _http.request({
            host: _t.endpoint.host || '127.0.0.1', port: _t.endpoint.port,
            path: '/send_group_msg', method: 'POST', headers: _headers, timeout: 18000
          }, function (res) {
            var _buf = '';
            res.on('data', function (c) { _buf += c; });
            res.on('end', function () {
              var _ok = false;
              try { var _j = JSON.parse(_buf); _ok = (_j.retcode === 0 || _j.status === 'ok'); } catch (e) {}
              if (_ok) {
                _done = true;
                log('[DutyPreheatHTTP] 换岗预热成功（' + (ev.account || ev.slotId) + '，第' + _tries + '次，群' + _gid + '）');
              } else if (_tries >= _MAX) {
                _done = true;
                log('[DutyPreheatHTTP] 换岗预热失败已放弃（' + (ev.account || ev.slotId) + '，' + _buf.slice(0, 80) + '）', 'WARN');
              } else {
                setTimeout(_preheatFire, 1500);
              }
            });
          });
          _req.on('error', function (e) {
            try { _req.destroy(); } catch (x) {}
            if (_done) return;
            if (_tries >= _MAX) { _done = true; log('[DutyPreheatHTTP] 预热请求失败放弃: ' + (e && e.message), 'WARN'); }
            else setTimeout(_preheatFire, 1500);
          });
          _req.on('timeout', function () { try { _req.destroy(); } catch (x) {} });
          _req.write(_body); _req.end();
        }
        setTimeout(_preheatFire, 0);
      },
    });
    // [WEB-SWITCH-ANNOUNCE] 任何调用方(adapter getClientWs / scheduler tick)检测到外部改 slots.json
    // 导致在岗变化，都立即播报一次。根治 Web 控制台切岗无播报：adapter 每次发消息先 reload，
    // 抢在 tick 之前同步了 mtime，导致 tick 里 _reloaded=false 检测不到变化。
    try {
      var _lastWebAnnounce = { id: null, at: 0 };
      const _origReload = slotRegistry.reloadIfChanged.bind(slotRegistry);
      slotRegistry.reloadIfChanged = function () {
        const _b = slotRegistry.getActive();
        const _bid = _b ? _b.id : null;
        const _r = _origReload();
        if (_r) {
          const _a = slotRegistry.getActive();
          const _aid = _a ? _a.id : null;
          if (_a && Number(_aid) !== Number(_bid)) {
            const _now = Date.now();
            if (!(_lastWebAnnounce.id === Number(_aid) && _now - _lastWebAnnounce.at < 5000)) {
              _lastWebAnnounce = { id: Number(_aid), at: _now };
              // [NO-LOOP] Web切岗播报已由 web/server.js announceDutyChange 直发，此处不再触发，避免双发/循环。
            }
          }
        }
        return _r;
      };
      log('[WEB-ANNOUNCE] reloadIfChanged 包装已挂载');
    } catch (e) { log('[WEB-ANNOUNCE] 包装失败: ' + (e && e.message)); }

    slotScheduler.start(Number(process.env.SEAPRO_SLOT_TICK_MS) || 3000);
    global.sea1.seapro.slotRegistry = slotRegistry;
    try { global.sea1.seapro.startKeepalive = _startKeepalive; global.sea1.seapro.stopKeepalive = _stopKeepalive; } catch (e) { }
    global.sea1.seapro.slotScheduler = slotScheduler;
    global.sea1.seapro.probeOnline = probeOnline;
    const snap = slotRegistry.snapshot();
    log('[Slot] 已挂载（' + snap.slots.length + ' 个岗位，当前在岗=' + (snap.activeSlot == null ? '未上岗' : snap.activeSlot) + '）');
  } catch (e) {
    log('[Slot] 挂载失败（不影响主流程）: ' + (e && e.message));
  }

  // ---- 插件状态回写 + 自动入市 ----
  function syncPlugins(trigger) {
    const pm = c.pluginManager;
    if (!pm) return;
    const loaded = Array.isArray(pm.plugins) ? pm.plugins : [];
    const loadedNames = new Set(loaded.map((p) => p && p.name).filter(Boolean));
    const state = {};
    // 目录里所有插件：标出是否加载成功
    let dirs = [];
    try { dirs = fs.readdirSync(PLUGINS, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch (e) {}
    for (const name of dirs) {
      const ok = loadedNames.has(name);
      const inst = loaded.find((p) => p && p.name === name);
      state[name] = { loaded: ok, enabled: ok, error: ok ? null : '未加载成功', ts: Date.now() };
      if (ok) {
        // 加载成功 → 自动登记进市场（用户核心需求：跑通即入市）
        const dir = path.join(PLUGINS, name);
        let man = { name, version: '', desc: '' };
        try {
          const pkg = readJson(path.join(dir, 'package.json'), null);
          if (pkg) man = { name, version: pkg.version || '', desc: pkg.description || '' };
        } catch (e) {}
        if (inst && inst.priority != null) man.priority = inst.priority;
        man.installed = true;
        man.source = 'local:' + dir;
        man.author = 'local';
        man.updatedAt = Date.now();
        writeJson(path.join(MARKET, name + '.json'), Object.assign(readJson(path.join(MARKET, name + '.json'), {}), man));
      }
    }
    writeJson(path.join(DATA, 'plugins-state.json'), state);
    if (trigger) log('插件状态已回写（' + loadedNames.size + '/' + dirs.length + ' 已加载）');
  }
  syncPlugins(true);

  // ---- bot 心跳状态 ----
  function beat() {
    // 各适配器当前"真实在线"的 self_id（叠加容器 get_status.online 校验，已剔除幽灵在线）
    const selfIds = {};
    try {
      if (global.sea1 && global.sea1.seapro && typeof global.sea1.seapro.probeOnline === 'function') {
        const m = global.sea1.seapro.probeOnline() || {};
        for (const k of Object.keys(m)) {
          if (!m[k]) continue;
          const i = k.indexOf(':');
          const ad = k.slice(0, i), uin = k.slice(i + 1);
          if (!ad || !uin) continue;
          (selfIds[ad] = selfIds[ad] || []).push(uin);
        }
      }
    } catch (e) { /* 状态采集失败不影响心跳 */ }
    writeJson(path.join(DATA, 'bot-state.json'), {
      state: 'running', pid: process.pid, startedAt, version: (c.config && c.config.version) || '',
      adapters: registry.status(), selfIds,
      pluginsLoaded: (c.pluginManager && c.pluginManager.plugins || []).length,
      ts: Date.now(),
    });
  }
  beat();
  const beatTimer = setInterval(beat, 5000);
  if (beatTimer.unref) beatTimer.unref();

  // ---- 信号 watcher：Web 后台操作热生效 ----
  const SIG = path.join(DATA, '.plugin-signal.json');
  let lastSig = 0;
  const sigTimer = setInterval(async () => {
    let st;
    try { st = fs.statSync(SIG); } catch (e) { return; }
    if (st.mtimeMs <= lastSig) return;
    lastSig = st.mtimeMs;
    const sig = readJson(SIG, null);
    if (!sig || !sig.action || !sig.name) return;
    const pm = c.pluginManager;
    if (!pm) return;
    log('收到插件信号: ' + sig.action + ' ' + sig.name);
    try {
      if (sig.action === 'enable' || sig.action === 'install') await pm.loadPlugin(sig.name);
      else if (sig.action === 'disable' || sig.action === 'uninstall') await pm.unloadPlugin(sig.name);
      else if (sig.action === 'reload') await pm.reloadPlugin(sig.name);
    } catch (e) { log('信号执行失败: ' + (e && e.message)); }
    syncPlugins(true);
  }, 2000);
  if (sigTimer.unref) sigTimer.unref();

  // ---- 群成员管理员动态同步（不硬编码 QQ 号：群成员变了自动跟上）----
  // 逻辑：调 Rosmontis get_group_member_list → 每个成员的 level 设为 2（管理员）
  const http = require('http');
  function postJson(urlStr, body, token) {
    return new Promise((resolve) => {
      let u;
      try { u = new URL(urlStr); } catch (e) { return resolve(null); }
      const data = JSON.stringify(body || {});
      const req = http.request({
        hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
          token ? { Authorization: 'Bearer ' + token } : {}),
      }, (res) => {
        let b = ''; res.setEncoding('utf8');
        res.on('data', (d) => { b += d; });
        res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { resolve(null); } });
      });
      req.on('error', () => resolve(null));
      req.setTimeout(15000, () => req.destroy());
      req.write(data); req.end();
    });
  }

  async function syncGroupAdmins(trigger) {
    const cfg = c.config || {};
    const groupId = String(cfg.admin_group_id || process.env.SEAPRO_ADMIN_GROUP || '').trim();
    if (!groupId) return;
    const rosUrl = (process.env.SEAPRO_ROSMONTIS_URL || 'http://127.0.0.1:23002').replace(/\/+$/, '');
    const token = process.env.SEAPRO_ROSMONTIS_TOKEN || '';
    const resp = await postJson(rosUrl + '/get_group_member_list', { group_id: Number(groupId) }, token);
    const members = (resp && resp.data) || [];
    if (!members.length) { log('[群管理] 拉取成员失败或为空，跳过（' + groupId + '）'); return; }
    const perm = global.sea1 && global.sea1.permission;
    if (!perm || typeof perm.setLevel !== 'function') { log('[群管理] 权限模块不可用，跳过'); return; }
    const operator = String(cfg.superAdmin || cfg.developer || (members[0] && members[0].user_id) || 'system');
    let ok = 0, fail = 0;
    for (const m of members) {
      const uin = m && m.user_id;
      if (!uin) continue;
      try {
        const r = await perm.setLevel(operator, String(uin), 2, '群成员自动管理员(' + groupId + ')');
        if (r && r.ok !== false) ok++; else fail++;
      } catch (e) { fail++; }
    }
    log('[群管理] 同步 ' + groupId + ' 成员管理员：成功 ' + ok + ' 失败 ' + fail + '（共 ' + members.length + '）' + (trigger ? ' [' + trigger + ']' : ''));
  }

  // 启动后 8 秒首同步（等连接就绪），之后每 10 分钟
  setTimeout(() => { syncGroupAdmins('boot').catch(() => {}); }, 8000);
  const adminTimer = setInterval(() => { syncGroupAdmins('periodic').catch(() => {}); }, 10 * 60 * 1000);
  if (adminTimer.unref) adminTimer.unref();

  // ---- [2026-12-02] 预热增强：双号 + 群成员服务（根治"上岗第一条指令慢5-8秒"）----
  // 根因：OneBot/Rosmontis 首次 sendMsg 要初始化群服务(加载群成员)，实测首次 4.9s、预热后 0.29s。
  // 旧预热只用 get_group_list(0.65s，不加载群成员) 且写死主号 23002 → 铁柱没预热、sendMsg 仍冷。
  // 新方案：从 accounts.json 动态读所有在线账号 endpoint+token，调 get_group_member_list 真预热。
  const _warmGroups = String(process.env.SEAPRO_WARMUP_GROUPS || (c.config && c.config.notify_groups || []).join(',') || '917023887')
    .split(',').map((x) => Number(String(x).trim())).filter((x) => x > 0);
  const _warmDone = {};
  function allEndpoints() {
    try {
      const aj = JSON.parse(fs.readFileSync(path.join(DATA, 'accounts.json'), 'utf8'));
      const list = (aj && Array.isArray(aj.accounts)) ? aj.accounts : [];
      const out = [];
      // [COLD-FIX2] endpoint 为空的账号（如主号382740461）不能跳过，否则它在岗时从没被预热=首条仍冷。
      // 按 adapter 默认值兜底，与 dutyRouter.endpointOf 保持一致。
      const ADAPTER_DEFAULT = {
        'ros-qq': { host: '127.0.0.1', port: 23002, token: 'seapro-test-token-20261124' },
        'ncqq':   { host: '127.0.0.1', port: 23002, token: 'seapro-test-token-20261124' },
        'sea3':   { host: '127.0.0.1', port: 23000, token: 'sea3verify-token-20261121' },
      };
      for (const a of list) {
        if (!a || a.enabled === false) continue;
        const adapter = String(a.adapter || (String(a.account || '').split(':')[0]) || 'ros-qq');
        const def = ADAPTER_DEFAULT[adapter] || ADAPTER_DEFAULT['ros-qq'];
        const ep = String((a.endpoint || '').trim()).replace(/\/+$/, '');
        if (!ep) {
          out.push({ host: def.host, port: def.port, token: String((a.apiToken || '').trim()) || def.token, account: a.account });
          continue;
        }
        const m = /^https?:\/\/([^:\/]+)(?::(\d+))?/.exec(ep);
        if (!m) continue;
        out.push({ host: m[1], port: Number(m[2]) || 80, token: String((a.apiToken || '').trim()) || def.token, account: a.account });
      }
      if (!out.length) out.push({ host: '127.0.0.1', port: 23002, token: process.env.SEAPRO_ROSMONTIS_TOKEN || 'seapro-test-token-20261124', account: 'default' });
      return out;
    } catch (e) { return [{ host: '127.0.0.1', port: 23002, token: 'seapro-test-token-20261124', account: 'default' }]; }
  }
  function postJsonHost(ep, action, params) {
    return new Promise((resolve) => {
      try {
        const data = JSON.stringify(params || {});
        const req = http.request({ hostname: ep.host, port: ep.port, path: '/' + action, method: 'POST',
          headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
            ep.token ? { Authorization: 'Bearer ' + ep.token } : {}) }, (res) => {
          let b = ''; res.setEncoding('utf8');
          res.on('data', (d) => { b += d; });
          res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { resolve(null); } });
        });
        req.on('error', () => resolve(null));
        req.setTimeout(12000, () => req.destroy());
        req.write(data); req.end();
      } catch (e) { resolve(null); }
    });
  }

  // [KEEPALIVE 方案A 2026-12-04] 零刷屏：保活默认关闭；切岗真预热由 web/server.js 的 /send_group_msg 承担。
  // 旧 v1/v2 失败根因：走 adapter.send()->wsSend()，主号哑WS(echo超时10s)或HTTP新建连接，
  //   每90s发一条慢4~10s的假预热，实测开窗期间真实指令仍慢7~10s——预热错通道，等于没做。
  // 保留真预热能力(可选)：设 SEAPRO_KEEPALIVE_MIN>0 开启定时保活，直连在岗endpoint的/send_group_msg+keepAlive。
  //   实测热态TTL 60~120s，故间隔默认60s(<TTL下限)才稳。默认0=关闭=零刷屏。
  // 全部用 var：消除 boot/早调用早于声明的 TDZ。
  var _kaTimer = null, _kaUntil = 0, _kaCount = 0;
  var _kaAgent = null, _kaAgentKey = '';
  function _kaGroup() {
    var envG = String(process.env.SEAPRO_KEEPALIVE_GROUP || '').trim();
    if (envG) return envG;
    var cfg = c.config || {};
    var g = (cfg.notify_groups || [])[0];
    return g ? String(g) : '';
  }
  var _kaMs = Math.max(30000, Number(process.env.SEAPRO_KEEPALIVE_MS) || 60000);
  var _kaMin = Number(process.env.SEAPRO_KEEPALIVE_MIN == null ? 0 : process.env.SEAPRO_KEEPALIVE_MIN);
  function _kaTarget() {
    try { return require('./dutyRouter.js').target(); } catch (e) { return null; }
  }
  function _kaAgentFor(ep) {
    var key = ep.host + ':' + ep.port;
    if (!_kaAgent || _kaAgentKey !== key) {
      try { if (_kaAgent) _kaAgent.destroy(); } catch (e) {}
      _kaAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 30000, maxSockets: 4, maxFreeSockets: 4, timeout: 60000 });
      _kaAgentKey = key;
    }
    return _kaAgent;
  }
  function _kaTick() {
    try {
      if (Date.now() > _kaUntil) { _stopKeepalive(); return; }
      var t = _kaTarget();
      var ep = t && t.endpoint;
      var g = _kaGroup();
      if (!ep || !ep.host || !ep.port || !g) return;
      var body = JSON.stringify({ group_id: Number(g), message: '\u00B7' });
      var headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
      if (ep.token) headers['Authorization'] = 'Bearer ' + ep.token;
      var t0 = Date.now();
      _kaCount++;
      var req = http.request({ host: ep.host, port: ep.port, path: '/send_group_msg', method: 'POST', headers: headers, agent: _kaAgentFor(ep) }, function (res) {
        res.resume();
        res.on('end', function () {
          var cost = Date.now() - t0;
          if (cost > 1500) log('[KEEPALIVE] 预热发送慢 ' + cost + 'ms (在岗' + (t.account || ep.port) + ')');
        });
      });
      req.on('error', function () {});
      req.setTimeout(15000, function () { req.destroy(); });
      req.end(body);
    } catch (e) { log('[KEEPALIVE] tick异常: ' + (e && e.message)); }
  }
  function _startKeepalive(reason) {
    if (!(_kaMin > 0)) return;
    _kaUntil = Math.max(_kaUntil, Date.now() + _kaMin * 60000);
    if (_kaTimer) { log('[KEEPALIVE] 窗口延长 ' + _kaMin + 'min (' + reason + ')'); _kaTick(); return; }
    _kaTimer = setInterval(_kaTick, _kaMs);
    if (_kaTimer.unref) _kaTimer.unref();
    var _t = setTimeout(_kaTick, 2500); if (_t.unref) _t.unref();
    log('[KEEPALIVE] v3真预热窗口启动 ' + _kaMin + 'min/每' + Math.round(_kaMs / 1000) + 's，群=' + (_kaGroup() || '(未配置)') + ' (' + reason + ')');
  }
  function _stopKeepalive() {
    if (_kaTimer) { clearInterval(_kaTimer); _kaTimer = null; }
    if (_kaAgent) { try { _kaAgent.destroy(); } catch (e) {} _kaAgent = null; }
    log('[KEEPALIVE] 保活窗口结束（共 ' + _kaCount + ' 次）');
  }
  // 方案A：不自动开窗（零刷屏）。切岗真预热由 web/server.js /send_group_msg 承担。
  // 需要定时保活时：global.sea1.seapro.startKeepalive('boot') 或设 SEAPRO_KEEPALIVE_MIN>0 后切岗。

  // [COLD-FIX 2026-12-04] 冷启动根治：旧预热只调 get_login_info/get_group_member_list，
  // 不触发协议端 sendMsg 会话通道初始化 = 永远无效（实测首条仍5s）。
  // 决定性实验：真发一条 sendMsg 后首条5.16s→后续0.27s，且空闲140s仍0.9s（不再冷）。
  // 故改为 boot 后对该 endpoint 真发一条静默私聊(superAdmin)，把冷启动放到无人等待的后台。
  // 私聊目标=管理员自己，不刷群；SEAPRO_WARMUP_SENDMSG=0 可关闭。切岗预热由方案A群播报负责。
  var _warmSendEnabled = String(process.env.SEAPRO_WARMUP_SENDMSG == null ? 1 : process.env.SEAPRO_WARMUP_SENDMSG) !== '0';
  var _warmTargetAdmin = '';
  try { _warmTargetAdmin = String((c.config || {}).superAdmin || (c.config || {}).developer || '').trim(); } catch (e) {}
  async function warmupEndpoint(ep, trigger) {
    try {
      const st = await postJsonHost(ep, 'get_login_info', {});
      if (!st || !st.data || !st.data.user_id) return false; // 未登录预热无意义
      if (_warmSendEnabled && _warmTargetAdmin) {
        const t0 = Date.now();
        const r = await postJsonHost(ep, 'send_msg', { user_id: Number(_warmTargetAdmin), message: '[静默预热·无需回复]' });
        const cost = Date.now() - t0;
        log('[预热-真发] ' + ep.account + ':' + ep.port + ' sendMsg ' + cost + 'ms' +
          ((r && (r.retcode === 0 || r.status === 'ok')) ? ' OK' : ' (未确认)') + (trigger ? ' [' + trigger + ']' : ''));
      }
      return true;
    } catch (e) { return false; }
  }
  global.sea1.seapro.warmupEndpoint = warmupEndpoint;
  global.sea1.seapro.allEndpoints = allEndpoints;
  async function warmupRosmontis(trigger) {
    const eps = allEndpoints();
    let ok = 0;
    for (const ep of eps) { if (await warmupEndpoint(ep, trigger)) ok++; }
    log('[预热] 完成 ' + ok + '/' + eps.length + ' 个账号' + (trigger ? ' [' + trigger + ']' : ''));
  }
  // boot 后真发一次吃掉冷启动；不再每15min无效轮询(避免反复打扰+无用API)
  setTimeout(() => { warmupRosmontis('boot').catch(() => {}); }, 8000);
  global.sea1.seapro.warmupRosmontis = warmupRosmontis;

  // ---- 岗位指令（群内切换/查询）：在 Gate 之前调用，管理员可用 ----
  /**
   * 处理岗位类指令。命中则返回 true（调用方应直接 return，不再分发）。
   * @param {string} text 消息文本
   * @param {string} userId 发送者
   * @param {string} groupId 群号
   * @param {function(string):Promise<any>} sendFn 回复函数（text）=> adapter.send(...)
   * @returns {Promise<boolean>}
   */
  async function handleSlotCommand(text, userId, groupId, sendFn) {
    const t = String(text || '').trim();
    if (!t) return false;
    const mSet = /^(?:上岗|切换岗位|切换岗)\s*#?(\d{1,3})$/.exec(t);
    const mNow = /^(?:几号岗|当前岗位|岗位状态|在岗)$/.test(t);
    const mList = /^(?:岗位列表|所有岗位|岗位一览)$/.test(t);
    if (!mSet && !mNow && !mList) return false;
    if (!slotScheduler || !slotRegistry) return false;

    // 权限：管理员（level>=2）才可操作；查询也限管理员，避免群内刷屏
    let isAdmin = false;
    try {
      const perm = global.sea1 && global.sea1.permission;
      isAdmin = !!(perm && typeof perm.hasLevelSync === 'function' && perm.hasLevelSync(String(userId), 2));
    } catch (e) { }
    if (!isAdmin) return true; // 静默吞掉（不回复，防刷屏）

    try {
      if (mSet) {
        const id = Number(mSet[1]);
        const r = slotScheduler.setActiveManual(id);
        if (r && r.ok) {
          const slot = slotRegistry.get(id);
          await sendFn('✅ 已切换：' + id + ' 号岗上岗（' + ((slot && slot.account) || '未绑定') + '）');
        } else {
          await sendFn('❌ 切换失败：' + ((r && r.error) || '未知原因'));
        }
        return true;
      }
      if (mNow) {
        const st = slotScheduler.status();
        const act = (st.slots || []).find((s) => s.active);
        await sendFn(act
          ? ('📍 当前在岗：' + act.label + '（' + act.account + '）' + (act.online ? ' · 在线' : ' · 离线'))
          : '📍 当前无岗位上岗（可用「岗位列表」查看）');
        return true;
      }
      if (mList) {
        const st = slotScheduler.status();
        const lines = (st.slots || []).map((s) =>
          (s.active ? '▶ ' : '  ') + s.id + '. ' + s.label + ' ' + (s.account || '未绑定') +
          (s.online ? ' [在线]' : ' [离线]') + (s.enabled === false ? ' [禁用]' : '') + (s.active ? ' [在岗]' : '')
        );
        await sendFn('📋 岗位列表（' + (st.slots || []).length + ' 个）\n' + (lines.join('\n') || '（空）'));
        return true;
      }
    } catch (e) {
      log('[Slot] 指令执行失败: ' + (e && e.message));
      return true;
    }
    return false;
  }

  global.sea1.seapro.handleSlotCommand = handleSlotCommand;

  return { registry, router, arbitrator, syncPlugins, syncGroupAdmins, handleSlotCommand };
}

module.exports = { attach };
