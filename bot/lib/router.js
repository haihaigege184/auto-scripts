'use strict';
/**
 * router.js —— 出站路由（决定「这条回复用哪个适配器发」）
 *
 * 旧代码的问题：插件里直接 `global.sea1.adapter.send(...)`，写死 QQ 适配器。
 * 多适配器后必须有一个统一出口，否则跨平台永远是空话。
 *
 * 解析优先级（从高到低）：
 *   1) 显式 platform（调用方指定要用哪个平台回）
 *   2) 会话绑定（这条会话最近从哪个 adapter 收到消息 → 就回哪里，最符合直觉）
 *   3) 默认平台（data/router.json 的 default，通常是 qq）
 *
 * 设计：纯逻辑 + 注入 registry，可单测；不做 IO。
 */

class Router {
  /**
   * @param {object} opts
   *   - registry {AdapterRegistry}
   *   - defaultPlatform {string}
   *   - bindTtlMs {number} 会话绑定过期（默认 30min）
   *   - logger {function}
   */
  constructor(opts) {
    const o = opts || {};
    this.registry = o.registry || null;
    this.defaultPlatform = o.defaultPlatform || 'qq';
    this.bindTtlMs = Number(o.bindTtlMs) || 30 * 60 * 1000;
    this.log = typeof o.logger === 'function' ? o.logger : function () {};
    /** @type {Map<string, {platform:string, at:number}>} 会话 → 平台绑定 */
    this.binds = new Map();
  }

  /** 会话键：platform 无关，用 groupId 或 userId */
  static sessionKey(groupId, userId) {
    return groupId ? ('g:' + groupId) : ('u:' + userId);
  }

  /** 记录「这条会话的消息来自哪个平台」——入站时调用 */
  bind(groupId, userId, platform) {
    const key = Router.sessionKey(groupId, userId);
    this.binds.set(key, { platform, at: Date.now() });
    // 顺手清理过期绑定，避免 Map 无限增长
    if (this.binds.size > 5000) {
      const now = Date.now();
      for (const [k, v] of this.binds) if (now - v.at > this.bindTtlMs) this.binds.delete(k);
    }
    return key;
  }

  /** 查询会话绑定（过期返回 null） */
  lookupBind(groupId, userId) {
    const key = Router.sessionKey(groupId, userId);
    const b = this.binds.get(key);
    if (!b) return null;
    if (Date.now() - b.at > this.bindTtlMs) { this.binds.delete(key); return null; }
    return b.platform;
  }

  /**
   * 解析出应该使用的 adapter 名。
   * @param {object} req {platform?, groupId?, userId?}
   * @returns {{name:string|null, reason:string}}
   */
  resolve(req) {
    const r = req || {};
    // 1) 显式 platform
    if (r.platform) {
      const hit = this._findRunningByPlatform(r.platform);
      if (hit) return { name: hit, reason: 'explicit-platform:' + r.platform };
      return { name: null, reason: 'platform-not-running:' + r.platform };
    }
    // 2) 会话绑定
    const bound = this.lookupBind(r.groupId, r.userId);
    if (bound) {
      const hit = this._findRunningByPlatform(bound);
      if (hit) return { name: hit, reason: 'session-bind:' + bound };
    }
    // 3) 默认平台
    const def = this._findRunningByPlatform(this.defaultPlatform);
    if (def) return { name: def, reason: 'default:' + this.defaultPlatform };
    // 4) 兜底：任意一个 running 的
    const any = this._firstRunning();
    if (any) return { name: any, reason: 'fallback-any' };
    return { name: null, reason: 'no-running-adapter' };
  }

  /**
   * 统一发送出口（插件应改调这个）。
   * @param {object} outbound {platform?, groupId?, userId?, content, options?}
   * @returns {Promise<{ok:boolean, adapter?:string, reason?:string, error?:string}>}
   */
  async send(outbound) {
    const o = outbound || {};
    if (!this.registry) return { ok: false, error: 'Router 未注入 registry' };
    const { name, reason } = this.resolve({ platform: o.platform, groupId: o.groupId, userId: o.userId });
    if (!name) return { ok: false, reason, error: '无可用适配器' };
    const e = this.registry.get(name);
    const inst = e && e.instance;
    if (!inst || typeof inst.send !== 'function') return { ok: false, adapter: name, error: '适配器未就绪' };
    try {
      const targetId = o.groupId || o.userId;
      const res = await inst.send(targetId, o.content, Object.assign({ groupId: o.groupId, userId: o.userId }, o.options || {}));
      return { ok: true, adapter: name, reason, result: res };
    } catch (err) {
      return { ok: false, adapter: name, error: String(err && err.message || err) };
    }
  }

  _findRunningByPlatform(platform) {
    if (!this.registry) return null;
    for (const e of this.registry.entries.values()) {
      if (e.platform === platform && e.status === 'running') return e.name;
    }
    // 再按名称精确匹配（有些 adapter platform 与 name 相同但大小写不同）
    for (const e of this.registry.entries.values()) {
      if (String(e.name).toLowerCase() === String(platform).toLowerCase() && e.status === 'running') return e.name;
    }
    return null;
  }

  _firstRunning() {
    if (!this.registry) return null;
    // 优先级数值小的优先
    const running = Array.from(this.registry.entries.values()).filter((e) => e.status === 'running');
    running.sort((a, b) => a.priority - b.priority);
    return running.length ? running[0].name : null;
  }
}

module.exports = { Router };
