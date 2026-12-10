/**
 * SEA1 模块化机器人系统 - QQ (NapCat OneBot11) 协议适配器
 * 职责：建立反向 WS 监听、标准化通信协议转换、事件上报至优先级拦截链
 *
 * [DUAL-WS 双冗余改造] sea2-bot 支持多个 NapCat WS 客户端同时连接：
 *   - 单连接 this.clientWs 改为多连接 this.clients(Map<connId, ws>)
 *   - 连接身份识别：NapCat 首条上报含 self_id，用于区分主号/docker 铁柱号
 *   - 按 channelManager 活跃通道选择发送目标：
 *       main   → self_id=1224720282（原生二进制 NapCat 主号）
 *       backup → self_id=2223932380（docker NapCat 铁柱号）
 *   - 目标连接不可用时回退任意可用连接；全部不可用 reject
 */

const fs = require('fs');
const http = require('http'); // [HTTP-KEEPALIVE 2026-12-02] HTTP出站保活，消除每连接8秒冷启动
const { EventEmitter } = require('events'); // [PKG-INBOX-FILE] 群文件事件总线
const WebSocket = require('ws');
const BaseAdapter = require('../base-adapter');

class NapcatAdapter extends BaseAdapter {
    constructor(config, pluginManager) {
        super('qq', config, pluginManager);
        // [PKG-INBOX-FILE] 与 tg 适配器同构的事件总线：插件用 adapter.on('file', h)
        // 就能同时订阅 QQ 群文件与 Telegram 群文件，不用写两套。
        this.bus = new EventEmitter();
        this.bus.setMaxListeners(50);
        this.wss = null;
        // [DUAL-WS] 多连接管理：Map<connId, ws>，connId 为自增连接序号
        this.clients = new Map();
        this.connSeq = 0;
        this.seqId = 0;
        this.pending = new Map();
        // [DUAL-WS] 通道身份常量（可经 config 覆盖，默认主号/铁柱号）
        this.mainSelfId = String((config && config.main_self_id) || '1224720282');
        this.backupSelfId = String((config && config.backup_self_id) || '2223932380');
        // [SEA3 收发] 第三通道身份（sea3 Rosmontis 登录号，可经 config/env 覆盖）
        this.sea3SelfId = String((config && config.sea3_self_id) || process.env.SEA3_SELF_ID || '3878916785');
        // [DUAL-WS] 重启通知仅触发一次，避免多连接重复推送
        this._rebootNotified = false;
        // [DUAL-WS] 双连接消息去重：Map<self_id:message_id, {ts}>，10s 后过期删除
        this._seenMsgs = new Map();
    }

    log(msg, level = 'INFO') {
        const time = new Date().toISOString().replace('T', ' ').substring(0, 19);
        console.log(`[${time}] [${level}] [Adapter-QQ] ${msg}`);
        try { if (!NapcatAdapter._logger) NapcatAdapter._logger = require('../../lib/appLogger.js'); if (NapcatAdapter._logger) NapcatAdapter._logger.log(level, 'adapter-qq', msg); } catch (e) {}
    }

    async connect() {
        const port = this.config.ws_port || 9092;
        const path = this.config.ws_path || '/api/bot/qqws';

        return new Promise((resolve, reject) => {
            try {
            this.wss = new WebSocket.Server({ port, path }, () => {
                this.log(`反向 WS 服务端已在端口 ${port} 成功启动! 监听路径: ${path}`);
                // 暴露适配器实例给插件（主动私聊通道），最小改动（与 global.sea1 兼容）
                global.sea1 = global.sea1 || {};
                global.sea1.adapter = this;
                resolve();
            });

                this.wss.on('connection', (ws, req) => {
                    const remote = req.socket.remoteAddress;
                    // [DUAL-WS] 每个连接独立入 Map，独立记录身份与连接序号
                    const connId = ++this.connSeq;
                    ws.connId = connId;
                    ws.selfId = null;
                    this.clients.set(connId, ws);
                    this.log(`NapCatQQ 客户端成功连入 (来自: ${remote}, 连接ID: ${connId}, 当前连接数: ${this.clients.size})`);

                    // [DUAL-WS] 仅首次连接触发重启通知（进程级一次性）
                    if (!this._rebootNotified) {
                        this._rebootNotified = true;
                        setTimeout(() => {
                            this.sendRebootNotification();
                        }, 5000);
                    }

                    ws.on('message', async (data) => {
                        try {
                            const rawText = data.toString();
                            const obj = JSON.parse(rawText);

                            // [DUAL-WS] 连接身份识别：NapCat 首条上报（meta_event/message）携带 self_id，
                            // 在 shouldProcess 之前记录，保证 meta_event(心跳) 也能建立身份。
                            if (obj && obj.self_id) {
                                const _newSid = String(obj.self_id);
                                const _changed = ws.selfId !== _newSid;   // [LOG-DEDUPE] 仅首次/变化时记录，心跳不再每5s刷屏
                                ws.selfId = _newSid;
                                if (_changed) {
                                    const tag = ws.selfId === this.mainSelfId ? '主号' :
                                        (ws.selfId === this.backupSelfId ? 'docker铁柱号' :
                                        (ws.selfId === this.sea3SelfId ? 'sea3异构框架' : '未知'));
                                    this.log(`连接身份识别: 连接ID=${connId} self_id=${ws.selfId} (${tag})`);
                                }
                            }

                            // [ECHO-FIX 2026-12-04] echo 回执必须先处理，且绝不走入站解耦：
                            // 根因：OneBot API 回执(带echo)不带 self_id → 旧代码回退 ws.selfId →
                            // 若该连接身份未知/非在岗，isDuty=false 直接 return 丢弃回执 → pending 干等10s超时。
                            // 现象：消息其实已发出(IN->OUT 28ms)，但 SLOW-SEND 报10s、API请求超时。
                            // echo 是 bot 自己 API 调用的响应，不是外部入站消息，故前置且不受岗位收发解耦约束。
                            if (obj.echo && this.pending.has(obj.echo)) {
                                const { resolve: apiResolve, timer } = this.pending.get(obj.echo);
                                clearTimeout(timer);
                                this.pending.delete(obj.echo);

                                if (obj.status === 'ok' || obj.retcode === 0) {
                                    apiResolve(obj);
                                } else {
                                    this.log(`API执行反馈失败: ${obj.message || '未知'} (echo: ${obj.echo})`, 'WARN');
                                    apiResolve({ status: 'failed', message: obj.message, retcode: obj.retcode });
                                }
                                return;
                            }

                            // [DUTY-INBOUND] 入站解耦：非在岗账号的消息直接丢弃，不进去重/插件链（不收）
                            try {
                                const _dr = require('../../lib/dutyRouter.js');
                                const _sid = (obj && obj.self_id != null) ? String(obj.self_id) : (ws.selfId || '');
                                if (!_dr.isDuty(_sid)) return;
                            } catch (e) { /* dutyRouter 异常时降级为不拦截，保持可用 */ }

                            // [DEDUP-FIX] 去重 key 改为纯 message_id：主号/铁柱号上报同一群消息 message_id 相同，带 self_id 会造成两个 key 不去重→双响
                            // 仅对 post_type==='message' 且有 message_id 的消息去重；API 响应（含 echo）已在上方 return，不受影响。
                            if (obj && obj.post_type === 'message' && obj.message_id !== undefined && obj.message_id !== null) {
                                // [DUTY-DEDUP] 去重key加 self_id 前缀：多账号同群在线时，主号/铁柱号上报同一条群消息
                                // real_seq 相同；旧key不含self_id→standby号(先上报)抢占去重key，被Gate拦掉后，
                                // 在岗号(后上报)的同条消息被当重复丢弃→切岗后无人处理、无回复。
                                // 加self_id后每账号独立去重；Gate(sea.js [SEAPRO-SLOT])仍只放行active账号，不会双响。
                                const k = String(obj.self_id || '') + ':' + String(obj.user_id || '') + ':' + String(obj.group_id || '') + ':' + String(obj.real_seq || obj.message_seq || obj.message_id || ''); // self_id 前缀实现按账号去重
                                if (this._seenMsgs.has(k)) { this.log('[DEDUP-HIT] self=' + String(obj.self_id) + ' real_seq=' + String(obj.real_seq)); return; }
                                this._seenMsgs.set(k, { ts: Date.now() });
                                setTimeout(() => { try { this._seenMsgs.delete(k); } catch (e) {} }, 10000);
                                // 极端场景防 Map 无限增长：顺带清理过期项
                                if (this._seenMsgs.size > 5000) {
                                    const now = Date.now();
                                    for (const [key, v] of this._seenMsgs.entries()) {
                                        if (now - v.ts > 10000) this._seenMsgs.delete(key);
                                    }
                                }
                            }

                            // [PKG-INBOX-FILE] 群文件上传：notice 事件没有 message 字段，
                            // 会被下面这行 shouldProcess() 丢掉，所以必须前置派发。
                            if (obj && obj.post_type === 'notice' && obj.notice_type === 'group_upload') {
                                try {
                                    const _f = obj.file || {};
                                    this.bus.emit('file', {
                                        platform: 'qq',
                                        groupId: obj.group_id ? String(obj.group_id) : null,
                                        userId: obj.user_id ? String(obj.user_id) : null,
                                        file: {
                                            id: String(_f.id || _f.file_id || ''),
                                            name: String(_f.name || _f.file_name || ''),
                                            size: Number(_f.size || _f.file_size || 0),
                                            busid: _f.busid,
                                        },
                                        raw: obj,
                                    });
                                    this.log('群文件事件: ' + String(_f.name || '') +
                                        ' (' + (Number(_f.size || 0) / 1048576).toFixed(2) + 'MB)');
                                } catch (e) { this.log('群文件事件派发失败: ' + e.message, 'WARN'); }
                            }

                            if (!this.shouldProcess(obj)) return;

                            const normalized = this.normalize(obj);

                            // [LOG-IN] 信息入站：仅真实消息打日志(排除心跳/API响应)，含群/私聊+发送者+内容摘要
                            if (obj && obj.post_type === 'message') {
                                const _inTag = obj.message_type === 'group' ? ('群' + String(obj.group_id || '')) : '私聊';
                                try {
                                    const _inTxt = String((obj.message && Array.isArray(obj.message))
                                        ? obj.message.map(function (m) { return (m && m.type === 'text') ? (m.data && m.data.text || '') : (m && m.type ? '[' + m.type + ']' : ''); }).join('')
                                        : (obj.raw_message || '')).slice(0, 120);
                                    this.log('[IN] ' + _inTag + ' user=' + String(obj.user_id || '') + ' self=' + String(obj.self_id || '') + ' msg=' + _inTxt);
                                } catch (e) {}
                            }

                            if (this.pluginManager && this.pluginManager.db) {
                                await this.handleIncomingMessage(
                                    obj,
                                    normalized.userId,
                                    normalized.groupId,
                                    normalized.message,
                                    this.pluginManager.db
                                );
                            } else {
                                await this.handleIncomingMessage(obj, normalized.userId, normalized.groupId, normalized.message, null);
                            }

                        } catch (e) {
                            this.log(`处理 NapCat 消息时发生内部错误: ${e.message}`, 'ERROR');
                        }
                    });

                    ws.on('close', (code) => {
                        this.log(`NapCatQQ 客户端断开连接 (连接ID: ${connId}, 状态码: ${code})`, 'WARN');
                        // [DUAL-WS] 仅移除当前连接，不影响其他连接
                        this.clients.delete(connId);
                        if (this.clients.size === 0) {
                            // 全部连接断开时才清理 pending，避免误杀其他连接的进行中请求
                            this.clearPendingTimers();
                        }
                    });

                    ws.on('error', (err) => {
                        this.log(`WS 客户端连接出错 (连接ID: ${connId}): ${err.message}`, 'ERROR');
                    });
                });

                this.wss.on('error', (err) => {
                    this.log(`反向 WS 服务监听失败: ${err.message}`, 'FATAL');
                    reject(err);
                });

            } catch (e) {
                this.log(`WS 启动逻辑发生致命崩盘: ${e.message}`, 'FATAL');
                reject(e);
            }
        });
    }

    async sendRebootNotification() {
        try {
            const admin = this.config.superAdmin;
            const sys = this.config.sysName || 'SEA1';
            if (!admin) {
                this.log('重启成功通知未下发（未配置 superAdmin）。');
                return;
            }
            // [SWITCH-NOTIFY] 读取「切换框架」发起群标记（sea1/sea2 共用 /root/sea2/run/last-switch-group.json）：
            //   群内指令 → 私发管理员 + 发送到发起群；非群内/过期/无标记 → 仅私发管理员。
            const markerPath = '/root/sea2/run/last-switch-group.json';
            let marker = null;
            try {
                if (fs.existsSync(markerPath)) {
                    marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
                }
            } catch (e) { /* 标记文件损坏按无处理 */ }
            const now = Date.now();
            const markerTs = Number(marker && marker.ts || 0);
            const fresh = !!(marker && marker.from === '群内' && marker.groupId && markerTs > 0 &&
                (now - markerTs) <= 10 * 60 * 1000);
            if (fresh) {
                await this.send(admin, '🌊 ' + sys + ' 模块化系统重启成功 (新内核已载入，仅私发管理员)。');
                await this.send(String(marker.groupId), '🌊 ' + sys + ' 模块化系统重启成功，已切换完成，系统恢复正常。', { groupId: String(marker.groupId) });
                try { fs.unlinkSync(markerPath); } catch (e) { /* 删除失败不影响通知 */ }
                this.log(`重启成功通知已下发：管理员 + 发起群 ${marker.groupId}。`);
            } else {
                // 兜底：仅私发管理员（非群内触发 / 标记过期 / 无标记）
                await this.send(admin, '🌊 ' + sys + ' 模块化系统重启成功 (新内核已载入，仅私发管理员)。');
                if (marker && markerTs > 0 && (now - markerTs) > 10 * 60 * 1000) {
                    try { fs.unlinkSync(markerPath); } catch (e) { /* 过期标记清理失败忽略 */ }
                }
                this.log('重启成功通知已成功下发（仅管理员）。');
            }
        } catch (e) {
            this.log(`推送重启通知失败: ${e.message}`, 'WARN');
        }
    }

    async disconnect() {
        // [DUAL-WS] 关闭所有客户端连接后停止服务
        for (const ws of this.clients.values()) {
            try {
                if (ws.readyState === WebSocket.OPEN) ws.close();
            } catch (e) { /* 忽略单个连接关闭异常 */ }
        }
        this.clients.clear();
        this.clearPendingTimers();
        if (this.wss) {
            this.wss.close();
            this.log('反向 WS 服务已安全停止并卸载。');
        }
    }

    // [PKG-INBOX-FILE] 极简订阅（对齐 tg 适配器的 adapter.on / adapter.off）
    on(event, handler) { this.bus.on(event, handler); return this; }
    off(event, handler) { this.bus.off(event, handler); return this; }

    shouldProcess(raw) {
        if (raw.post_type === 'meta_event') return false;
        if (raw.status === 'ok' && raw.retcode !== undefined && !raw.echo) return false;
        if (raw.self_id && raw.user_id && String(raw.self_id) === String(raw.user_id)) return false;
        if (!raw.message && raw.post_type !== 'message') return false;
        return true;
    }

    normalize(raw) {
        let text = '';
        const attachments = [];
        let message = raw.message || '';

        if (Array.isArray(message)) {
            for (const seg of message) {
                if (seg.type === 'text') {
                    text += seg.data.text;
                } else if (seg.type === 'image') {
                    let cq = `[CQ:image,file=${seg.data.file}`;
                    if (seg.data.url) cq += `,url=${seg.data.url}`;
                    cq += ']';
                    text += cq;
                    attachments.push({ type: 'image', file: seg.data.file, url: seg.data.url || '' });
                } else if (seg.type === 'file') {
                    let cq = `[CQ:file,file=${seg.data.file}`;
                    if (seg.data.url) cq += `,url=${seg.data.url}`;
                    cq += ']';
                    text += cq;
                    attachments.push({ type: 'file', file: seg.data.file, url: seg.data.url || '' });
                } else {
                    text += JSON.stringify(seg);
                }
            }
        } else {
            text = String(message);
            const imgRe = /\[CQ:image,file=([^,\]]+)(?:,url=([^\]]+))?\]/g;
            let m;
            while ((m = imgRe.exec(text)) !== null) {
                attachments.push({ type: 'image', file: m[1], url: m[2] || '' });
            }
        }

        return {
            userId: String(raw.user_id || ''),
            groupId: raw.group_id ? String(raw.group_id) : null,
            message: text,
            attachments
        };
    }

    async send(targetId, content, options = {}) {
        const echo = String(++this.seqId);

        let message;
        if (options.type === 'image') {
            message = [{ type: 'image', data: { file: `base64://${content}` } }];
        } else {
            message = content;
        }

        let params = {};
        if (options.groupId || options.group_id) {
            params.group_id = Number(options.groupId || options.group_id);
            params.message = message;
        } else {
            params.user_id = Number(targetId);
            params.message = message;
        }

        // [SLOW-SEND] 出站耗时诊断：>800ms 留痕，定位冷启动/哑连接超时（正常热态<800ms）
        const _t0 = Date.now();
        const _label = (params.group_id ? ('群' + params.group_id) : ('私' + params.user_id));
        return this.wsSend({
            action: 'send_msg',
            params: params,
            echo: echo
        }).then((r) => {
            const _cost = Date.now() - _t0;
            if (_cost > 800) this.log('[SLOW-SEND] ' + _label + ' cost=' + _cost + 'ms', 'WARN');
            return r;
        });
    }

    /**
     * [DUAL-WS] 读取当前活跃通道（channelManager 状态机）
     * @returns {string} 'main' | 'backup'；channelManager 不可用时默认 'main'
     */
    getActiveChannel() {
        // [SEA3 收发] role=SEA3_ACTIVE 时优先走 sea3 通道（读 role 文件，不依赖 cm 双通道状态机）
        try {
            const gate = require('../lib/sea3SendGate.js');
            const roleReader = global.sea1 && global.sea1.channelManager &&
                typeof global.sea1.channelManager.getRole === 'function'
                ? global.sea1.channelManager.getRole
                : null;
            const role = roleReader ? roleReader() : '';
            if (gate.isSea3Role(role)) return 'sea3';
        } catch (e) { /* sea3 模块缺失或读取失败 → 维持原逻辑 */ }
        try {
            const cm = global.sea1 && global.sea1.channelManager;
            if (cm && typeof cm.getChannel === 'function') {
                const ch = cm.getChannel();
                return ch === 'backup' ? 'backup' : 'main';
            }
        } catch (e) { /* 读取失败回退 main */ }
        return 'main';
    }

    /** [SEA3 收发] 是否存在在线的 sea3 连接（供 sea.js 发送闸门判断旁路是否就绪） */
    hasSea3Connection() {
        // [SEAPRO] 单容器单号：不依赖硬编码 sea3SelfId（号随时会变），有任意活跃连接即视为 sea3 通道就绪。
        // 生产 sea2 不启用本改动（各号并存需要精确区分），只有 seapro 的副本这样判定。
        if (process.env.SEAPRO_SINGLE_ACCOUNT === '1') {
            for (const ws of this.clients.values()) {
                if (ws.readyState === WebSocket.OPEN) return true;
            }
            return false;
        }
        for (const ws of this.clients.values()) {
            if (ws.readyState === WebSocket.OPEN && ws.selfId && String(ws.selfId) === this.sea3SelfId) {
                return true;
            }
        }
        return false;
    }

    /**
     * [DUAL-WS] 按通道选择发送目标连接
     * 选择优先级：
     *   1. self_id 精确匹配（main→主号 1224720282，backup→铁柱号 2223932380）
     *   2. 身份未知（连接后首条消息前）→ 按连接顺序取最早未知者（main 优先第一连接）
     *   3. 回退任意可用连接
     * @param {string} [channel] 'main' | 'backup'，缺省取 getActiveChannel()
     * @returns {WebSocket|null}
     */
    getClientWs(channel) {
        // [SEAPRO-DUTY-SEND] 根治：出站发送账号 = 岗位调度在岗账号（在岗=发送账号）
        // 只要岗位表有 activeSlot 且该账号有在线连接，就强制用它发送；
        // 找不到在岗账号连接则 fail-closed（返回 null），绝不回退别的号造成串号。
        // 仅当岗位调度未启用（无 activeSlot / 空岗位表）才继续走原 role/channelManager 逻辑。
        try {
            const _sp = global.sea1 && global.sea1.seapro;
            const _reg = _sp && _sp.slotRegistry;
            if (_reg && typeof _reg.getActive === 'function') {
                if (typeof _reg.reloadIfChanged === 'function') { try { _reg.reloadIfChanged(); } catch (e) {} }
                const _dr = require('../../lib/dutyRouter.js');
                const _t = _dr.target();
                const _uin = _t ? _t.uin : null;
                if (_uin) {
                    let _dutyWs = null;
                    for (const ws of this.clients.values()) {
                        if (ws.readyState === WebSocket.OPEN && ws.selfId && String(ws.selfId) === String(_uin)) { _dutyWs = ws; break; }
                    }
                    if (!_dutyWs) {
                        this.log('[DUTY-SEND] 在岗账号 ' + _t.account + ' WS未就绪，转HTTP兜底（仍绑在岗，不串号）', 'WARN');
                        return null;
                    }
                    this.log('[DUTY-SEND] 使用在岗账号 ' + _t.account + ' 发送（slot=' + _t.slotId + '）');
                    return _dutyWs;
                }
            }
        } catch (e) { /* 岗位模块异常 → 回退原 role 逻辑 */ }
        const ch = channel || this.getActiveChannel();
        // [SEA3 收发] sea3 通道精确匹配 sea3 self_id（3878916785）
        const preferId = ch === 'sea3' ? this.sea3SelfId
            : (ch === 'backup' ? this.backupSelfId : this.mainSelfId);
        const openClients = [];

        for (const ws of this.clients.values()) {
            if (ws.readyState === WebSocket.OPEN) {
                openClients.push(ws);
            }
        }

        // 1. self_id 精确匹配（按连接顺序，保持确定性）
        let matched = null;
        for (const ws of openClients) {
            if (ws.selfId && String(ws.selfId) === preferId) { matched = ws; break; }
        }
        if (matched) return matched;

        // [SEA3 收发] sea3 通道 fail-closed：找不到 sea3 连接绝不能回退到主号/未知连接，
        // 否则 sea3 在岗时消息会发错号。宁可返回 null（发送失败可感知）也不串号。
        if (ch === 'sea3') return null;

        // 2. 身份未知连接（首条上报前）→ 按连接顺序（connId 小者先连入）
        for (const ws of openClients) {
            if (!ws.selfId) return ws;
        }

        // 3. 回退任意可用连接
        return openClients.length > 0 ? openClients[0] : null;
    }

    wsSend(payload) {
        return new Promise((resolve, reject) => {
            try { console.log('[LAT] send ' + Date.now() + ' action=' + (payload && payload.action)); } catch (e) {}
            // [DUAL-WS] 按活跃通道选择连接；目标不可用自动回退任意连接
            const client = this.getClientWs();
            if (!client || client.readyState !== WebSocket.OPEN) {
                // [HTTP-EGRESS] WS反向连接不可用(重连间隙) → 用HTTP endpoint兜底，仍绑定在岗账号不会串号
                this.sendViaHttp(payload).then(function (r) { resolve(r); }, function (e) { reject(e); });
                return;
            }

            const echo = payload.echo;
            const raw = JSON.stringify(payload);

            const timer = setTimeout(() => {
                if (this.pending.has(echo)) {
                    this.pending.delete(echo);
                    this.log(`API请求超时: ${payload.action} (echo: ${echo})`, 'WARN');
                    resolve({ status: 'timeout', message: 'API响应超时' });
                }
            }, 10000);

            this.pending.set(echo, { resolve, timer });
            // [LOG-OUT] 信息出站：action+目标inbound+内容摘要(不含token等敏感字段)
            try {
                const _p = payload && payload.params || {};
                const _outTo = _p.group_id ? ('群' + _p.group_id) : (_p.user_id ? ('私' + _p.user_id) : '-');
                const _outTxt = String(_p.message || '').replace(/\s+/g, ' ').slice(0, 120);
                this.log('[OUT] ' + (payload && payload.action || '?') + ' -> ' + _outTo + ' self=' + String(client.selfId || '') + ' msg=' + _outTxt);
            } catch (e) {}
            try {
                client.send(raw);
            } catch (e) {
                this.pending.delete(echo);
                clearTimeout(timer);
                reject(e);
            }
        });
    }

    /** [HTTP-EGRESS] 走 HTTP endpoint 发送（绑定在岗账号，绕开不稳的反向WS连接） */
    sendViaHttp(payload) {
        return new Promise((resolve, reject) => {
            try {
                const _dr = require('../../lib/dutyRouter.js');
                const _t = _dr.target();
                if (!_t || !_t.endpoint || !_t.endpoint.port) return reject(new Error('无在岗HTTP端点'));
                // [HTTP-KEEPALIVE] 复用长连接：OneBot/Rosmontis 对新TCP连接首次请求有约8秒初始化，
                // 实测每次新建连接 send 8.6s、keep-alive 复用 0.28s。切岗瞬间WS未就绪走HTTP时尤其明显。
                if (!NapcatAdapter._kaAgents) NapcatAdapter._kaAgents = new Map();
                const _epKey = String(_t.endpoint.host) + ':' + String(_t.endpoint.port);
                let _agent = NapcatAdapter._kaAgents.get(_epKey);
                if (!_agent) {
                    _agent = new http.Agent({ keepAlive: true, keepAliveMsecs: 30000, maxSockets: 4, maxFreeSockets: 4, timeout: 60000 });
                    NapcatAdapter._kaAgents.set(_epKey, _agent);
                }
                const action = (payload && payload.action) || 'send_msg';
                const body = JSON.stringify((payload && payload.params) || {});
                const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body, 'utf8') };
                if (_t.endpoint.token) headers['Authorization'] = 'Bearer ' + _t.endpoint.token;
                const req = http.request({ host: _t.endpoint.host || '127.0.0.1', port: _t.endpoint.port,
                    path: '/' + action, method: 'POST', headers: headers, timeout: 8000, agent: _agent }, (res) => {
                    let buf = '';
                    res.on('data', (c) => { buf += c; });
                    res.on('end', () => {
                        let parsed = null;
                        try { parsed = JSON.parse(buf); } catch (e) {}
                        if (parsed && (parsed.retcode === 0 || parsed.status === 'ok')) {
                            this.log('[HTTP-EGRESS] ' + action + ' 经在岗 ' + _t.account + ':' + _t.endpoint.port + ' 发送成功');
                            resolve(parsed);
                        } else {
                            reject(new Error('HTTP API失败:' + (parsed && parsed.retcode != null ? parsed.retcode : '无响应')));
                        }
                    });
                });
                req.on('error', (e) => reject(e));
                req.on('timeout', () => { try { req.destroy(); } catch (e) {} reject(new Error('HTTP超时')); });
                req.write(body);
                req.end();
            } catch (e) { reject(e); }
        });
    }

    clearPendingTimers() {
        for (const [echo, { timer }] of this.pending.entries()) {
            clearTimeout(timer);
            this.pending.delete(echo);
        }
    }
}

module.exports = NapcatAdapter;
