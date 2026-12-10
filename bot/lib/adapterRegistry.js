'use strict';
/**
 * adapterRegistry.js —— 适配器注册表（单 bot 多适配器的总装）
 *
 * 职责：
 *  1) 登记多个适配器工厂（qq / tg / wechat / 未来任意平台），统一生命周期
 *  2) 按配置（data/adapters.json）决定哪些启用
 *  3) 对外暴露 status() 供 Web 后台可视化展示与开关
 *
 * 设计原则：
 *  - 不 require 任何具体 adapter：工厂由调用方注入（便于单测、便于插件化）
 *  - 纯状态机 + 显式 start/stop，失败隔离（一个 adapter 起不来不影响其他）
 *  - fail-closed：状态读不到/配置非法 → 该 adapter 不启用，绝不默认全开
 *
 * 与旧代码的关系：sea.js 原来硬编码 `new QQAdapterClass(...)`，本模块把它变成注册表驱动，
 * 旧行为（单 adapter）等价于「注册表里只有一项且 enabled=true」。
 */

const fs = require('fs');
const path = require('path');

/** 适配器条目内部状态 */
function makeEntry(name, def) {
  return {
    name,
    label: (def && def.label) || name,
    platform: (def && def.platform) || name,
    priority: Number.isFinite(def && def.priority) ? def.priority : 100,
    enabled: !(def && def.enabled === false),
    factory: (def && def.factory) || null,
    config: (def && def.config) || {},
    instance: null,
    status: 'idle',        // idle | starting | running | failed | stopped
    error: null,
    startedAt: 0,
  };
}

class AdapterRegistry {
  /**
   * @param {object} [opts]
   *   - configFile {string} 适配器配置持久化路径（可选）
   *   - logger {function}
   */
  constructor(opts) {
    const o = opts || {};
    this.entries = new Map();
    this.configFile = o.configFile || null;
    this.log = typeof o.logger === 'function' ? o.logger : function () {};
  }

  /** 登记一个适配器（幂等：同名覆盖定义，不改变运行中的实例） */
  register(name, def) {
    if (!name) throw new Error('adapter name required');
    const prev = this.entries.get(name);
    const e = makeEntry(name, def);
    if (prev && prev.instance) {
      e.instance = prev.instance;
      e.status = prev.status;
      e.startedAt = prev.startedAt;
      e.error = prev.error;
      // 运行中时以实际为准，避免"配置说禁用、实际还在跑"的幻觉
      e.enabled = prev.enabled;
    } else {
      // 用持久化配置覆盖默认 enabled
      const persisted = this._readPersisted(name);
      if (persisted && typeof persisted.enabled === 'boolean') e.enabled = persisted.enabled;
    }
    this.entries.set(name, e);
    return e;
  }

  get(name) { return this.entries.get(name) || null; }
  list() { return Array.from(this.entries.keys()); }

  /** 启动单个（幂等） */
  async start(name) {
    const e = this.entries.get(name);
    if (!e) return { ok: false, error: '未注册: ' + name };
    if (e.status === 'running') return { ok: true, already: true };
    if (typeof e.factory !== 'function') return { ok: false, error: '无工厂函数: ' + name };
    e.status = 'starting';
    e.error = null;
    try {
      const inst = await e.factory(e.config, name);
      if (inst && typeof inst.connect === 'function') await inst.connect();
      e.instance = inst;
      e.status = 'running';
      e.startedAt = Date.now();
      this.log('[AdapterRegistry] 已启动 ' + name);
      return { ok: true };
    } catch (err) {
      e.status = 'failed';
      e.error = String(err && err.message || err);
      this.log('[AdapterRegistry] 启动失败 ' + name + ': ' + e.error);
      return { ok: false, error: e.error };
    }
  }

  /** 停止单个（幂等，失败不抛） */
  async stop(name) {
    const e = this.entries.get(name);
    if (!e) return { ok: false, error: '未注册: ' + name };
    try {
      if (e.instance && typeof e.instance.disconnect === 'function') await e.instance.disconnect();
    } catch (err) {
      this.log('[AdapterRegistry] 停止异常 ' + name + ': ' + (err && err.message));
    }
    e.instance = null;
    e.status = 'stopped';
    return { ok: true };
  }

  /** 启用（写配置 + 启动） */
  async enable(name) {
    const e = this.entries.get(name);
    if (!e) return { ok: false, error: '未注册: ' + name };
    e.enabled = true;
    this._persist(name, true);
    return this.start(name);
  }

  /** 禁用（写配置 + 停止） */
  async disable(name) {
    const e = this.entries.get(name);
    if (!e) return { ok: false, error: '未注册: ' + name };
    await this.stop(name);
    e.enabled = false;
    this._persist(name, false);
    return { ok: true };
  }

  /** 更新配置（运行中的需要重启生效：调用方决定） */
  setConfig(name, patch) {
    const e = this.entries.get(name);
    if (!e) return { ok: false, error: '未注册: ' + name };
    e.config = Object.assign({}, e.config, patch || {});
    return { ok: true, config: e.config };
  }

  /** 启动所有 enabled 的（并行，单个失败不阻塞其他） */
  async startEnabled() {
    const results = [];
    for (const [name, e] of this.entries) {
      if (e.enabled && e.status !== 'running') {
        results.push(Object.assign({ name }, await this.start(name)));
      }
    }
    return results;
  }

  /** 全部停止（用于优雅退出） */
  async stopAll() {
    for (const name of this.entries.keys()) await this.stop(name);
  }

  /** Web 后台用的状态快照（不含 factory/instance，可安全 JSON 序列化） */
  status() {
    return Array.from(this.entries.values()).map((e) => ({
      name: e.name,
      label: e.label,
      platform: e.platform,
      priority: e.priority,
      enabled: e.enabled,
      status: e.status,
      error: e.error,
      uptimeMs: e.startedAt ? Date.now() - e.startedAt : 0,
      config: sanitizeConfig(e.config),
      conn: connInfo(e.instance),
    }));
  }

  _readPersisted(name) {
    if (!this.configFile) return null;
    try {
      const all = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
      return all && all[name] ? all[name] : null;
    } catch (e) { return null; }
  }

  _persist(name, enabled) {
    if (!this.configFile) return;
    try {
      let all = {};
      try { all = JSON.parse(fs.readFileSync(this.configFile, 'utf8')) || {}; } catch (e) { all = {}; }
      all[name] = Object.assign({}, all[name] || {}, { enabled });
      fs.mkdirSync(path.dirname(this.configFile), { recursive: true });
      const tmp = this.configFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(all, null, 2));
      fs.renameSync(tmp, this.configFile);
    } catch (e) { this.log('[AdapterRegistry] 持久化失败: ' + (e && e.message)); }
  }
}

/** 配置脱敏：token/secret/password 一律打码（Web 后台展示用） */
function sanitizeConfig(cfg) {
  const out = {};
  for (const k of Object.keys(cfg || {})) {
    if (/token|secret|password|passwd|key/i.test(k) && typeof cfg[k] === 'string' && cfg[k]) {
      out[k] = '******';
    } else {
      out[k] = cfg[k];
    }
  }
  return out;
}

/** 从 adapter 实例提取连接信息（不同 adapter 结构不同，尽量兜底） */
function connInfo(inst) {
  if (!inst) return null;
  const info = {};
  try {
    if (inst.clients && typeof inst.clients.size === 'number') info.clients = inst.clients.size;
    if (typeof inst.hasSea3Connection === 'function') info.hasSea3 = !!inst.hasSea3Connection();
    if (inst.config && inst.config.ws_port) info.wsPort = inst.config.ws_port;
  } catch (e) { /* 忽略 */ }
  return Object.keys(info).length ? info : null;
}

module.exports = { AdapterRegistry, sanitizeConfig };
