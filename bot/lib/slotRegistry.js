'use strict';
/**
 * slotRegistry.js —— 岗位注册表（"值班表"）
 *
 * 概念（海哥 2026-11-27 定的模型）：
 *   岗位（Slot）= 逻辑服务位，有编号（1号岗、2号岗…），可无限扩展；
 *   账号（Account）= <adapterName>:<uin>，如 ros-qq:382740461 / ncqq:1224720282；
 *   一个岗位绑定一个账号；默认 1 号岗优先上岗，故障离线则 2 号岗顺位接替。
 *
 * 本模块只负责「岗位表」的持久化与读写，不做选举（选举在 slotScheduler）。
 *
 * 数据文件（默认 /root/seapro/data/slots.json）：
 * {
 *   "platform": "qq",
 *   "activeSlot": 1,            // 当前在岗岗位 id（null = 未上岗）
 *   "manualAt": 0,              // 最近一次手动切换时间（防止自动顺位马上覆盖）
 *   "slots": [
 *     { "id": 1, "account": "ros-qq:382740461", "label": "1号岗", "enabled": true },
 *     { "id": 2, "account": "ncqq:1224720282",  "label": "2号岗", "enabled": true }
 *   ]
 * }
 */
const fs = require('fs');
const path = require('path');

class SlotRegistry {
  /**
   * @param {object} opts
   *   - file {string} 持久化路径
   *   - logger {function}
   */
  constructor(opts) {
    const o = opts || {};
    this.file = o.file || path.join(__dirname, '..', '..', 'data', 'slots.json');
    this.log = typeof o.logger === 'function' ? o.logger : function () {};
    this.data = { platform: 'qq', activeSlot: null, manualAt: 0, slots: [] };
    this.load();
  }

  load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const o = JSON.parse(raw);
      if (o && typeof o === 'object') {
        this.data = {
          platform: o.platform || 'qq',
          activeSlot: o.activeSlot === undefined ? null : o.activeSlot,
          manualAt: Number(o.manualAt) || 0,
          slots: Array.isArray(o.slots) ? o.slots.filter((s) => s && s.id != null).map(normalizeSlot) : [],
        };
      }
      try { this._mtime = fs.statSync(this.file).mtimeMs; } catch (e) { }
    } catch (e) {
      /* 文件不存在/损坏 → 保持空表（等价"未启用岗位模式"，不影响现有行为） */
    }
    return this.data;
  }

  /** 外部（Web/另一个进程）改过文件则重新加载；返回是否发生了 reload */
  reloadIfChanged() {
    let mt = 0;
    try { mt = fs.statSync(this.file).mtimeMs; } catch (e) { return false; }
    if (mt && mt !== this._mtime) { this.load(); return true; }
    return false;
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
      fs.renameSync(tmp, this.file);
      return true;
    } catch (e) {
      this.log('[Slot] 保存失败: ' + (e && e.message));
      return false;
    }
  }

  /** 岗位列表（按 id 升序 —— 就是"上岗优先级"） */
  list() {
    return this.data.slots.slice().sort((a, b) => a.id - b.id);
  }

  get(id) {
    return this.data.slots.find((s) => Number(s.id) === Number(id)) || null;
  }

  /** 新增/更新岗位（id 相同则覆盖 account/label/enabled） */
  upsert(slot) {
    if (!slot || slot.id == null) return { ok: false, error: 'id 必填' };
    const id = Number(slot.id);
    if (!Number.isFinite(id) || id <= 0) return { ok: false, error: 'id 必须是正整数' };
    const idx = this.data.slots.findIndex((s) => Number(s.id) === id);
    const next = normalizeSlot(Object.assign({}, idx >= 0 ? this.data.slots[idx] : {}, slot, { id }));
    if (idx >= 0) this.data.slots[idx] = next;
    else this.data.slots.push(next);
    this.save();
    return { ok: true, slot: next };
  }

  remove(id) {
    const before = this.data.slots.length;
    this.data.slots = this.data.slots.filter((s) => Number(s.id) !== Number(id));
    if (this.data.activeSlot != null && Number(this.data.activeSlot) === Number(id)) {
      this.data.activeSlot = null;
    }
    this.save();
    return { ok: this.data.slots.length !== before };
  }

  /** 设置当前在岗岗位（manual=true 时记录 manualAt，抑制自动顺位） */
  setActive(id, manual) {
    const v = id == null ? null : Number(id);
    if (v != null && !this.get(v)) return { ok: false, error: '岗位不存在: ' + id };
    this.data.activeSlot = v;
    if (manual) this.data.manualAt = Date.now();
    this.save();
    return { ok: true, activeSlot: v };
  }

  getActive() {
    return this.data.activeSlot == null ? null : this.get(this.data.activeSlot);
  }

  /** 全量快照（给 Web/调度器） */
  snapshot() {
    return {
      platform: this.data.platform,
      activeSlot: this.data.activeSlot,
      manualAt: this.data.manualAt,
      slots: this.list(),
    };
  }
}

function normalizeSlot(s) {
  return {
    id: Number(s.id),
    account: String(s.account || '').trim(),   // <adapter>:<uin>
    label: String(s.label || (Number(s.id) + '号岗')),
    enabled: s.enabled !== false,
    remark: s.remark ? String(s.remark) : '',
  };
}

module.exports = { SlotRegistry, normalizeSlot };
