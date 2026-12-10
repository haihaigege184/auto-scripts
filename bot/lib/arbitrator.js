'use strict';
/**
 * arbitrator.js —— 入站仲裁（多适配器同时收到同一事件时，只让一个处理）
 *
 * 为什么需要：
 *   生产上 NapCat 配了两条反向 WS（sea1:9092 / sea2:9093），同一批消息会推给两个 bot，
 *   靠 framework.role 进程级闸门过滤——只要闸门判断有偏差就双响。
 *   多适配器场景更复杂：qq + tg + 微信可能同时收到同一事件（跨平台转发场景）。
 *
 * 本模块做「消息级」仲裁：
 *   - 去重：同一事实（同群同人同消息）在 TTL 窗口内只放行一次
 *   - 抢优先级：后到但优先级更高的适配器可以抢占（preempt）
 *   - 幂等：同一 key 重复调用返回同一结论
 *
 * 纯逻辑 + 内存态，可单测；不做 IO。
 */

class Arbitrator {
  /**
   * @param {object} [opts]
   *   - ttlMs {number} 去重窗口，默认 10s（覆盖多适配器到达抖动）
   *   - logger {function}
   */
  constructor(opts) {
    const o = opts || {};
    this.ttlMs = Number(o.ttlMs) || 10000;
    this.log = typeof o.logger === 'function' ? o.logger : function () {};
    /** @type {Map<string, {adapter:string, priority:number, at:number}>} */
    this.seen = new Map();
  }

  /** 事件指纹：平台无关（同一群同一条消息，不管从哪个适配器来，key 相同） */
  static key(ev) {
    const e = ev || {};
    const gid = e.groupId != null && e.groupId !== '' ? e.groupId : ('u' + (e.userId || ''));
    const mid = e.msgId != null && e.msgId !== '' ? e.msgId
      : (e.realSeq != null ? ('s' + e.realSeq) : '');
    if (!mid) return null; // 无消息号无法去重，交由上层决定
    return String(gid) + ':' + String(mid);
  }

  /**
   * 是否放行本次事件。
   * @param {object} ev {groupId, userId, msgId?, realSeq?, adapter, priority?}
   * @returns {{admit:boolean, reason:string, key?:string, winner?:string}}
   */
  admit(ev) {
    const key = Arbitrator.key(ev);
    if (!key) return { admit: true, reason: 'no-msg-id' };
    const now = Date.now();
    const prev = this.seen.get(key);
    const pr = Number.isFinite(ev && ev.priority) ? ev.priority : 100;

    if (prev && (now - prev.at) < this.ttlMs) {
      // 窗口内重复：优先级更小（更高）才允许抢占
      if (pr < prev.priority) {
        this.seen.set(key, { adapter: ev.adapter, priority: pr, at: now });
        this.log('[Arbitrator] 抢占 ' + key + ': ' + prev.adapter + ' -> ' + ev.adapter);
        return { admit: true, reason: 'preempt', key, winner: ev.adapter };
      }
      this.log('[Arbitrator] 去重丢弃 ' + key + '（已由 ' + prev.adapter + ' 处理）');
      return { admit: false, reason: 'duplicate', key, winner: prev.adapter };
    }

    this.seen.set(key, { adapter: ev.adapter, priority: pr, at: now });
    // 惰性清理，避免 Map 膨胀
    if (this.seen.size > 4000) this._gc(now);
    return { admit: true, reason: 'first', key, winner: ev.adapter };
  }

  _gc(now) {
    for (const [k, v] of this.seen) {
      if (now - v.at > this.ttlMs) this.seen.delete(k);
    }
  }

  /** 状态快照（Web 后台展示） */
  status() {
    return { ttlMs: this.ttlMs, tracked: this.seen.size };
  }
}

module.exports = { Arbitrator };
