'use strict';
/**
 * dutyRouter.js — 岗位路由指针（单一真源）
 *
 * 设计（海哥 2026-12-01 定型）：岗位调度 = 路由程序，activeSlot = 指针。
 *   - 在岗账号：耦合收发（入站处理 + 出站从它的连接/端点发）
 *   - 非在岗账号：临时解耦，不收不发
 *   - 切岗只改指针，收发自动跟随，无散落条件判断
 *
 * 本模块只读 slots.json + accounts.json，提供：
 *   target()  -> {uin, adapter, account, endpoint:{host,port,token}} | null（未启用岗位）
 *   isDuty(selfId) -> bool（selfId 是否为在岗账号；未启用岗位时恒 true）
 *   dutySelfId() -> string | null
 * 纯函数 + 2s 缓存；不写任何文件、不依赖全局状态，便于单测。
 */
const fs = require('fs');
const path = require('path');

const DATA = process.env.SEAPRO_DATA_DIR || path.join(__dirname, '..', '..', 'data');
const SLOTS_FILE = path.join(DATA, 'slots.json');
const ACCOUNTS_FILE = path.join(DATA, 'accounts.json');
const TTL_MS = 2000;

// 与 web/server.js ADAPTER_DEFAULTS 保持一致（账号 endpoint 为空时的兜底）
const ADAPTER_DEFAULTS = {
  'ros-qq': { host: '127.0.0.1', port: 23002, token: 'seapro-test-token-20261124' },
  'ncqq':   { host: '127.0.0.1', port: 23002, token: 'seapro-test-token-20261124' },
  'sea3':   { host: '127.0.0.1', port: 23000, token: 'sea3verify-token-20261121' },
};

let _cache = null;
let _cacheAt = 0;
let _mtime = '';

// [DUTY-CACHE-FIX] slots.json / accounts.json 任一变化立即失效缓存，不再等 2s TTL。
// 根治：Web切岗写文件后，切岗瞬间 in/isDuty 仍读旧在岗号→主号消息被丢、旧号发言/播报。
function filesMtime() {
  try {
    return String(fs.statSync(SLOTS_FILE).mtimeMs) + ':' + String(fs.statSync(ACCOUNTS_FILE).mtimeMs);
  } catch (e) { return '0:0'; }
}

function readJson(f) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; }
}

function endpointOf(acc, adapter) {
  const ep = String((acc && acc.endpoint) || '').trim().replace(/\/+$/, '');
  let host = null, port = null, token = '';
  if (ep) {
    const m = /^https?:\/\/([^:\/]+)(?::(\d+))?/.exec(ep);
    if (m) { host = m[1]; if (m[2]) port = Number(m[2]); }
    token = String((acc && acc.apiToken) || '').trim();
  }
  if (!host || !port) {
    const a = String(adapter || (acc && acc.adapter) || '');
    const def = ADAPTER_DEFAULTS[a] || (a.indexOf('sea3') === 0 ? ADAPTER_DEFAULTS.sea3 : null) || {};
    if (!host) host = def.host || '127.0.0.1';
    if (!port) port = def.port || null;
    if (!token) token = def.token || '';
  }
  return { host, port, token };
}

function compute() {
  const slots = readJson(SLOTS_FILE);
  const accounts = readJson(ACCOUNTS_FILE);
  const activeId = slots && slots.activeSlot != null ? Number(slots.activeSlot) : null;
  const slot = (activeId != null && slots && Array.isArray(slots.slots))
    ? slots.slots.find((s) => s && Number(s.id) === activeId)
    : null;
  // 未启用岗位（无 activeSlot / 找不到岗位）→ null，调用方维持原行为
  if (!slot || !slot.account) return null;
  const full = String(slot.account);
  const cut = full.indexOf(':');
  const adapter = cut > 0 ? full.slice(0, cut) : full;
  const uinFromKey = cut > 0 ? full.slice(cut + 1) : full;
  const accList = (accounts && Array.isArray(accounts.accounts)) ? accounts.accounts : [];
  const acc = accList.find((a) => a && String(a.account) === full) || { account: full, adapter };
  // [KERNEL-UIN 2026-12-10] 真相源=accounts.json 的 uin 字段(内核实时号)，
  // 不再用 account key 截取的预置号(2223932380)。key 保留仅为稳定 endpoint(23002)。
  // 入站 isDuty 与出站 target 统一用真实 uin，根治 core30 上报真身被判非在岗丢弃。
  const uin = (acc && acc.uin && String(acc.uin).trim()) ? String(acc.uin).trim() : uinFromKey;
  return {
    uin, adapter, account: full, slotId: activeId,
    endpoint: endpointOf(acc, adapter),
  };
}

/** 当前在岗目标；未启用岗位返回 null。2s 缓存。 */
function target() {
  const now = Date.now();
  const mt = filesMtime();
  if (!_cache || (now - _cacheAt) > TTL_MS || mt !== _mtime) {
    _cache = compute();
    _cacheAt = now;
    _mtime = mt;
  }
  return _cache;
}

/** selfId 是否为在岗账号。未启用岗位时恒 true（不限制）。身份未知时 false（fail-closed 不收）。 */
function isDuty(selfId) {
  const t = target();
  if (!t) return true;
  if (selfId == null || selfId === '') return false;
  return String(selfId) === String(t.uin);
}

function dutySelfId() {
  const t = target();
  return t ? t.uin : null;
}

function invalidate() { _cache = null; _cacheAt = 0; _mtime = ''; }

module.exports = { target, isDuty, dutySelfId, invalidate, endpointOf };
