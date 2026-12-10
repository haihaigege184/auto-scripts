'use strict';
/**
 * slotScheduler.js —— 岗位调度（谁上岗）
 *
 * 规则（海哥 2026-11-27）：
 *   1) 默认 1 号岗优先上岗（按 id 升序）
 *   2) 在岗账号故障/离线 → 顺位到下一个 enabled 且在线 的岗位
 *   3) 页面/群指令可手动切换 → 手动后一段时间内不被自动顺位覆盖（防抖）
 *   4) 未配置任何岗位 → 不启用岗位模式（现有行为不变，全放行）
 *
 * 纯逻辑 + 注入 probeOnline，可单测。
 */

/**
 * 选举：按 id 升序，返回第一个 enabled 且在线的岗位 id（无则 null）。
 * @param {Array} slots [{id, account, enabled}]
 * @param {Record<string, boolean>} onlineMap { 'ros-qq:382740461': true }
 * @returns {number|null}
 */
function electActive(slots, onlineMap) {
  const list = (Array.isArray(slots) ? slots : [])
    .filter((s) => s && s.enabled !== false && s.account)
    .slice()
    .sort((a, b) => Number(a.id) - Number(b.id));
  for (const s of list) {
    if (onlineMap && onlineMap[s.account]) return Number(s.id);
  }
  return null;
}

class SlotScheduler {
  /**
   * @param {object} opts
   *   - registry {SlotRegistry}
   *   - probeOnline {function(): Record<string, boolean>}
   *   - logger {function}
   *   - manualHoldMs {number} 手动切换后的静默期（默认 5 分钟）
   */
  constructor(opts) {
    const o = opts || {};
    this.registry = o.registry;
    this.probeOnline = typeof o.probeOnline === 'function' ? o.probeOnline : function () { return {}; };
    this.log = typeof o.logger === 'function' ? o.logger : function () {};
    this.manualHoldMs = Number(o.manualHoldMs) || 5 * 60 * 1000;
    this.onDutyChange = typeof o.onDutyChange === 'function' ? o.onDutyChange : null;
    this.timer = null;
    this.lastTick = null;
  }

  /** 单次巡检：返回 {action, ...} —— 纯决策，副作用只有 registry.setActive */
  tick(trigger) {
    if (!this.registry) return { action: 'no-registry' };
    // Web/另一进程改过 slots.json（手动上岗/增删岗位）→ 先同步；检测在岗变化用于播报
    const _activeBefore = this.registry.getActive();
    const _beforeId = _activeBefore ? _activeBefore.id : null;
    let _reloaded = false;
    try { if (typeof this.registry.reloadIfChanged === 'function') _reloaded = this.registry.reloadIfChanged(); } catch (e) { }
    const slots = this.registry.list();
    if (!slots.length) return { action: 'slot-mode-off' };

    const online = this.probeOnline() || {};
    const active = this.registry.getActive();

    // 0) Web 端改过 slots.json 导致在岗变化 → 播报（新号由 duty 指针自动发出）
    if (_reloaded && active && Number(active.id) !== Number(_beforeId)) {
      this._fireChange(active.id, 'web');
    }

    // 1) 当前在岗仍在线 → 保持
    if (active && online[active.account]) {
      this.lastTick = { action: 'hold', activeSlot: active.id, at: Date.now() };
      return this.lastTick;
    }

    // 2) 手动静默期：刚手动切过，别马上被自动顺位抢走
    const sinceManual = Date.now() - (Number(this.registry.data.manualAt) || 0);
    if (sinceManual < this.manualHoldMs) {
      this.lastTick = { action: 'hold-manual', activeSlot: active ? active.id : null, remainMs: this.manualHoldMs - sinceManual };
      return this.lastTick;
    }

    // 3) 顺位选举
    const next = electActive(slots, online);
    if (next == null) {
      // 无在线岗位 → 清空在岗，避免"账号已离线但页面仍显示正在上岗"（2026-11-29 实测踩坑）。
      // shouldHandle 对 !active 返回 allow:false，语义一致：没人在线就不放行消息。
      if (active) {
        this.registry.setActive(null, false);
        this.log('[Slot] 在岗账号离线且无在线顺位 → 清空在岗（原 ' + active.id + ':' + active.account + '）');
        this.lastTick = { action: 'clear-offline', from: active.id, account: active.account, at: Date.now() };
      } else {
        this.lastTick = { action: 'no-online-slot' };
      }
      return this.lastTick;
    }
    if (active && Number(active.id) === next) {
      this.lastTick = { action: 'hold', activeSlot: next, at: Date.now() };
      return this.lastTick;
    }
    this.registry.setActive(next, false);
    this._fireChange(next, active ? 'failover' : 'elect');
    this.lastTick = {
      action: active ? 'failover' : 'elect',
      from: active ? active.id : null,
      to: next,
      reason: active ? 'active-offline(' + active.account + ')' : 'first-online',
      at: Date.now(),
    };
    this.log('[Slot] ' + this.lastTick.action + ' ' + (active ? active.id + '→' : '') + next + ' (' + this.lastTick.reason + ')');
    return this.lastTick;
  }

  /** 入站判定：这条消息该不该由当前适配器/账号处理 */
  shouldHandle(account) {
    if (!this.registry) return { allow: true, reason: 'no-registry' };
    const slots = this.registry.list();
    if (!slots.length) return { allow: true, reason: 'slot-mode-off' };
    const active = this.registry.getActive();
    if (!active) return { allow: false, reason: 'no-active-slot' };
    if (String(active.account) === String(account)) return { allow: true, reason: 'active-slot' };
    // [ADAPTER-GATE v3 2026-12-10] 在岗判定按适配器通道匹配（active slot 绑定的桥通道），
    // 根治 selfUin 空/换号导致的 self_id 依赖问题。account = "adapter:self_id"。
    try {
      const fs = require('fs');
      const path = require('path');
      const DATA = process.env.SEAPRO_DATA_DIR || path.join(__dirname, '..', '..', 'data');
      const accs = JSON.parse(fs.readFileSync(path.join(DATA, 'accounts.json'), 'utf8'));
      const list = (accs && Array.isArray(accs.accounts)) ? accs.accounts : [];
      const k = String(account || '');
      const kCut = k.indexOf(':');
      const msgAdapter = kCut > 0 ? k.slice(0, kCut) : '';
      const activeRec = list.find(function (a) { return a && String(a.account) === String(active.account); });
      const activeFull = String((activeRec && activeRec.account) || active.account || '');
      const aCut = activeFull.indexOf(':');
      const activeAdapter = (activeRec && activeRec.adapter) || (aCut > 0 ? activeFull.slice(0, aCut) : activeFull);
      if (msgAdapter && activeAdapter && msgAdapter === activeAdapter) {
        return { allow: true, reason: 'active-adapter(' + activeAdapter + ')' };
      }
      if (msgAdapter && activeAdapter && msgAdapter !== activeAdapter) {
        return { allow: false, reason: 'standby-adapter(' + activeAdapter + ')' };
      }
    } catch (e) { /* fallback 继续原判定 */ }
    // [UIN-GATE-FIX 2026-12-10] account key 可能是预置假号(如 ros-qq:2223932380)，实际登录号以
    // accounts.json 的 uin 字段为准(与 dutyRouter.compute 同源)。按内核真实 uin 比较在岗，
    // 根治"在岗=假号key → 真身消息 standby 丢弃"导致一号岗群内零回复。
    try {
        const fs = require('fs');
        const path = require('path');
        const DATA = process.env.SEAPRO_DATA_DIR || path.join(__dirname, '..', '..', 'data');
        const accs = JSON.parse(fs.readFileSync(path.join(DATA, 'accounts.json'), 'utf8'));
        const list = (accs && Array.isArray(accs.accounts)) ? accs.accounts : [];
        const uinOf = function (key) {
            const rec = list.find(function (a) { return a && String(a.account) === String(key); });
            const k = String(key || '');
            const cut = k.indexOf(':');
            const fromKey = cut > 0 ? k.slice(cut + 1) : k;
            return (rec && rec.uin && String(rec.uin).trim()) ? String(rec.uin).trim() : fromKey;
        };
        const au = uinOf(active.account);
        // [UIN-GATE-FIX v2 2026-12-10] 上报侧 self_id 是内核真实号(桥getLoginInfo已归位)，
        // 直接取冒号后缀，不按key查accounts.json条目——否则上报key会与预置条目撞车
        // (如 ros-qq:3878916785 曾是sea3预置条目)，导致在岗真身被误拒。
        const k2 = String(account || '');
        const c2 = k2.indexOf(':');
        const mu = c2 > 0 ? k2.slice(c2 + 1) : k2;
        if (au && au === mu) return { allow: true, reason: 'active-slot(uin)' };
    } catch (e) { /* 归一化异常回退原判定 */ }
    return { allow: false, reason: 'standby(' + active.account + ')' };
  }

  /** 手动上岗（页面/群指令） */
  setActiveManual(id) {
    const r = this.registry.setActive(id, true);
    if (r.ok) {
      this.log('[Slot] 手动上岗 → ' + id);
      this._fireChange(r.activeSlot, 'manual');
    }
    return r;
  }

  /** 触发在岗变化回调（异步、异常不影响调度） */
  _fireChange(slotId, reason) {
    if (!this.onDutyChange) return;
    try {
      const slot = this.registry.get(slotId);
      const res = this.onDutyChange({ slotId, account: slot ? slot.account : null, reason, at: Date.now() });
      if (res && typeof res.catch === 'function') res.catch((e) => this.log('[Slot] onDutyChange 异常: ' + (e && e.message)));
    } catch (e) { this.log('[Slot] onDutyChange 异常: ' + (e && e.message)); }
  }

  start(intervalMs) {
    if (this.timer) return;
    const iv = Number(intervalMs) || 15000;
    this.timer = setInterval(() => { try { this.tick('timer'); } catch (e) { } }, iv);
    if (this.timer.unref) this.timer.unref();
    this.log('[Slot] 调度器启动（interval=' + iv + 'ms, manualHold=' + Math.round(this.manualHoldMs / 1000) + 's）');
  }

  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }

  /** 快照（给 Web）：每个岗位带上 online/active 标记 */
  status() {
    const online = this.probeOnline() || {};
    const snap = this.registry ? this.registry.snapshot() : { slots: [], activeSlot: null };
    return {
      platform: snap.platform,
      activeSlot: snap.activeSlot,
      manualAt: snap.manualAt,
      slots: snap.slots.map((s) => ({
        id: s.id,
        label: s.label,
        account: s.account,
        enabled: s.enabled !== false,
        online: !!online[s.account],
        active: Number(snap.activeSlot) === Number(s.id),
      })),
      lastTick: this.lastTick,
    };
  }
}

module.exports = { SlotScheduler, electActive };
