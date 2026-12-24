/**
 * SEA2 插件：onems —— 毫秒镜像 (1ms.run) 签到「人工过码」通道
 *
 * 与 easyfrp 插件同构（验证码挑战-应答，QQ 私聊收答案），差异：
 *   1. 答案不是 4 位数字，而是「看图读数」：
 *      - 滑块题: 直接回复缺口中心 x 坐标（整数，按图上刻度 0~494）
 *      - 点选题: 回复依次点击的坐标，如  132,88;250,140
 *      脚本端收到答案后自己换算成拖动/点击并继续签到。
 *   2. QQ 命令触发 1ms 签到任务（默认青龙任务 646）。
 *
 * 对外接口（默认监听 0.0.0.0:13005，青龙容器经 172.17.0.1 访问）：
 *   POST /webhook/captcha          {imageBase64, task?, hint?, admin?}
 *        → 把验证码图片 + 说明私发给管理员，登记一个待确认 challenge
 *        → {ok, challengeId, ttlSec}
 *   GET  /webhook/captcha/result?id=<challengeId> | ?task=<task>
 *        → {ok, status: pending|answered, answer, challengeId}
 *   POST /webhook/captcha/answer   {id, answer}  仅本机(127.0.0.1)调试用
 *   GET  /health
 *
 * QQ 命令（超管，群聊/私聊均可）：
 *   「毫秒签到 / 毫秒镜像 / 毫秒镜像签到 / 1ms / 1ms签到」→ 触发青龙签到任务 646
 *
 * 安全铁律：
 *   - 答案只接受 superAdmin 的【私聊】文本；群里回复一律不采纳。
 *   - challenge 带随机 id + 10 分钟 TTL，过期自动清理。
 *   - 4 位纯数字不在这里收（留给 easyfrp 过码答案，避免串台）。
 *
 * 环境变量 / 可配置：
 *   ONEMS_PORT (默认 13005)   ONEMS_HOST (默认 0.0.0.0)
 *   ONEMS_ADMIN (可选, 未设则取 config.superAdmin)
 *   ONEMS_TASK_ID (默认 646)  要触发的青龙任务 ID
 *   QL_API_BASE (默认 http://127.0.0.1:5701)
 *   QL_AUTH_JSON (默认 /root/ql1/config/auth.json)
 */

'use strict';

const BasePlugin = require('../base-plugin');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');

const CHALLENGE_TTL_MS = 10 * 60 * 1000;   // challenge 最长存活 10 分钟

// 可接受的人工答案：数字 + 常见分隔符（逗号/分号/空格/顿号/冒号/等号/x）
const ANSWER_RE = /^[\d\s,;；，、.．:：=xX\-]+$/;

class OnemsPlugin extends BasePlugin {
    constructor(name, config) {
        super(name, config);
        this.priority = 50;
        // 不拦截任何消息：onMessage 只做识别，恒返回 false
        this.permissionLevel = 0;

        this.superAdmin = String(config.superAdmin || process.env.ONEMS_ADMIN || '');
        this.host = process.env.ONEMS_HOST || '0.0.0.0';
        this.port = parseInt(process.env.ONEMS_PORT || '13005', 10);

        this._server = null;
        // Map<challengeId, {id, task, admin, createdAt, answer}>
        this._challenges = new Map();
        this._log('init superAdmin=%s port=%s signTask=%s',
            this.superAdmin || '(none)', this.port, process.env.ONEMS_TASK_ID || '646');
    }

    _log(fmt, ...args) {
        const msg = typeof fmt === 'string' && args.length
            ? fmt.replace(/%[sd]/g, () => String(args.shift()))
            : fmt;
        console.log('[onems] ' + msg);
    }

    async _sendPrivate(adminUin, text) {
        const adapter = global.sea1 && global.sea1.adapter;
        if (!adapter || typeof adapter.send !== 'function') {
            this._log('私发跳过：适配器未就绪');
            return false;
        }
        try {
            await adapter.send(String(adminUin), text);
            this._log('私发管理员 %s -> OK', adminUin);
            return true;
        } catch (e) {
            this._log('私发管理员 %s -> FAIL: %s', adminUin, (e && e.message) || e);
            return false;
        }
    }

    async _sendImage(adminUin, base64Raw) {
        const adapter = global.sea1 && global.sea1.adapter;
        if (!adapter || typeof adapter.send !== 'function') {
            this._log('发图跳过：适配器未就绪');
            return false;
        }
        const b64 = String(base64Raw).replace(/^data:image\/\w+;base64,/, '').trim();
        if (!b64 || b64.length < 32) {
            this._log('发图失败：imageBase64 为空或过短 (len=%d)', b64.length);
            return false;
        }
        try {
            await adapter.send(String(adminUin), b64, { type: 'image' });
            this._log('验证码图片 -> 私发 %s OK (%d 字符)', adminUin, b64.length);
            return true;
        } catch (e) {
            this._log('验证码图片 -> 私发 %s FAIL: %s', adminUin, (e && e.message) || e);
            return false;
        }
    }

    _gc() {
        const now = Date.now();
        for (const [id, c] of this._challenges) {
            if (now - c.createdAt > CHALLENGE_TTL_MS) this._challenges.delete(id);
        }
    }

    // ==================== HTTP: 验证码挑战-应答 ====================

    _handleCaptchaPost(req, res) {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', async () => {
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            let payload;
            try {
                payload = JSON.parse(body || '{}');
            } catch (e) {
                res.statusCode = 400;
                res.end(JSON.stringify({ ok: false, error: 'invalid json' }));
                return;
            }
            const image = String(payload.imageBase64 || '');
            const task = String(payload.task || 'onems').replace(/[^\w.-]/g, '').slice(0, 40);
            const hint = String(payload.hint || '').slice(0, 600);
            let admin = String(payload.admin || '').trim();
            if (admin && !/^\d{5,12}$/.test(admin)) admin = '';
            const target = admin || String(this.superAdmin || '').trim();
            if (!target) {
                res.statusCode = 400;
                res.end(JSON.stringify({ ok: false, error: 'no admin configured' }));
                return;
            }
            if (!image) {
                res.statusCode = 400;
                res.end(JSON.stringify({ ok: false, error: 'imageBase64 required' }));
                return;
            }

            const okImg = await this._sendImage(target, image);
            if (!okImg) {
                res.statusCode = 502;
                res.end(JSON.stringify({ ok: false, error: 'send image failed' }));
                return;
            }
            this._gc();
            const id = crypto.randomBytes(8).toString('hex');
            this._challenges.set(id, {
                id, task, admin: target, createdAt: Date.now(), answer: null
            });
            this._log('challenge 创建 id=%s task=%s admin=%s', id, task, target);

            const lines = [];
            lines.push('🔐 毫秒镜像 (1ms) 签到验证码');
            if (hint) lines.push(hint);
            lines.push('（私聊直接回复答案即可；10 分钟内有效）');
            await this._sendPrivate(target, lines.join('\n'));

            res.statusCode = 200;
            res.end(JSON.stringify({ ok: true, challengeId: id, admin: target, ttlSec: CHALLENGE_TTL_MS / 1000 }));
        });
    }

    _handleCaptchaResult(req, res, query) {
        this._gc();
        const id = String(query.get('id') || '').trim();
        const task = String(query.get('task') || '').trim();
        let found = null;
        if (id && this._challenges.has(id)) {
            found = this._challenges.get(id);
        } else if (task) {
            for (const c of this._challenges.values()) {
                if (c.task !== task || c.answer === null) continue;
                if (!found || c.createdAt > found.createdAt) found = c;
            }
        }
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        if (!found) {
            res.statusCode = 200;
            res.end(JSON.stringify({ ok: true, status: 'pending', answer: null }));
            return;
        }
        res.statusCode = 200;
        res.end(JSON.stringify({
            ok: true,
            status: found.answer === null ? 'pending' : 'answered',
            answer: found.answer,
            challengeId: found.id,
        }));
    }

    /** 仅本机调试用：直接落一个答案（模拟 QQ 回复）。 */
    _handleDebugAnswer(req, res) {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            const ra = String((req.socket && req.socket.remoteAddress) || '');
            const local = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
            if (!local) {
                res.statusCode = 403;
                res.end(JSON.stringify({ ok: false, error: 'loopback only' }));
                return;
            }
            let p = {};
            try { p = JSON.parse(body || '{}'); } catch (e) {}
            this._gc();
            const c = this._challenges.get(String(p.id || ''));
            if (!c) {
                res.statusCode = 404;
                res.end(JSON.stringify({ ok: false, error: 'challenge not found' }));
                return;
            }
            c.answer = String(p.answer || '').trim();
            this._log('[debug] challenge %s 答案 = %s', c.id, c.answer);
            res.statusCode = 200;
            res.end(JSON.stringify({ ok: true }));
        });
    }

    // ==================== QQ 命令：主动触发 1ms 签到 ====================

    async _runCrontask(taskId) {
        const id = parseInt(taskId, 10);
        if (!id) return { ok: false, error: 'bad taskId' };
        const authPath = process.env.QL_AUTH_JSON || '/root/ql1/config/auth.json';
        const base = process.env.QL_API_BASE || 'http://127.0.0.1:5701';
        let token = '';
        try {
            token = JSON.parse(fs.readFileSync(authPath, 'utf8')).token || '';
        } catch (e) {
            return { ok: false, error: `读取 ${authPath} 失败: ${e.message}` };
        }
        if (!token) return { ok: false, error: 'auth.json 里没有 token' };

        const doPut = async (url, bodyStr) => {
            if (typeof fetch === 'function') {
                const r = await fetch(url, {
                    method: 'PUT',
                    headers: {
                        'Content-Type': 'application/json',
                        Authorization: 'Bearer ' + token,
                    },
                    body: bodyStr,
                });
                return { status: r.status, text: await r.text() };
            }
            return new Promise((resolve, reject) => {
                const u = new URL(url);
                const req = http.request({
                    hostname: u.hostname, port: u.port || 80, path: u.pathname,
                    method: 'PUT',
                    headers: {
                        'Content-Type': 'application/json',
                        'Content-Length': Buffer.byteLength(bodyStr),
                        Authorization: 'Bearer ' + token,
                    },
                }, (r2) => {
                    let b = '';
                    r2.on('data', (c) => (b += c));
                    r2.on('end', () => resolve({ status: r2.statusCode, text: b }));
                });
                req.on('error', reject);
                req.write(bodyStr);
                req.end();
            });
        };

        try {
            // ⚠️ /api/crons/run 要【裸数组】 [646]
            const r = await doPut(base + '/api/crons/run', JSON.stringify([id]));
            let obj = {};
            try { obj = JSON.parse(r.text || '{}'); } catch (e) { /* 非 JSON 也算到达 */ }
            const ok = r.status === 200 && obj.code !== 401;
            this._log('触发青龙任务 %d -> HTTP %d %s', id, r.status, String(obj.msg || obj.message || '').slice(0, 80));
            return { ok, status: r.status, msg: obj.msg || obj.message || '' };
        } catch (e) {
            this._log('触发青龙任务 %d 失败: %s', id, (e && e.message) || e);
            return { ok: false, error: String((e && e.message) || e) };
        }
    }

    async _handleCommand(context, msg, sender) {
        const t = msg.replace(/^[#！!\/]/, '').trim();
        const isSign = /^(毫秒签到|毫秒镜像|毫秒镜像签到|1ms|1ms签到|onems)(\s*签到)?$/i.test(t);
        if (!isSign) return false;
        const taskId = process.env.ONEMS_TASK_ID || '646';
        if (typeof context.reply === 'function') {
            await context.reply('⏳ 正在触发毫秒镜像 (1ms) 签到，稍后会把验证码图片发给你，按图上刻度回复答案即可。');
        }
        const r = await this._runCrontask(taskId);
        if (r.ok) {
            this._log('管理员 %s 主动触发 1ms 签到任务 %s', sender, taskId);
            if (typeof context.reply === 'function') {
                await context.reply(`✅ 已触发签到任务（#${taskId}），验证码图片马上到。`);
            }
        } else if (typeof context.reply === 'function') {
            await context.reply(`❌ 触发失败：${r.error || r.msg || ('HTTP ' + r.status)}`);
        }
        return false;
    }

    async onMessage(context) {
        const msg = String((context && context.msg) || '').trim();
        if (!msg) return false;
        const sender = String((context && context.userId) || '').trim();
        const groupId = context && context.groupId ? String(context.groupId) : '';

        // 1) 命令：超管（群聊/私聊均可用）触发 1ms 签到
        if (this.superAdmin && sender === String(this.superAdmin)) {
            if (await this._handleCommand(context, msg, sender)) return false;
        }

        // 2) 答案：只在私聊里收 + 只认 superAdmin
        if (groupId) return false;
        if (!this.superAdmin || sender !== String(this.superAdmin)) return false;

        this._gc();
        const pending = [...this._challenges.values()]
            .filter((c) => c.answer === null && c.admin === sender)
            .sort((a, b) => b.createdAt - a.createdAt);
        if (!pending.length) return false;

        if (!ANSWER_RE.test(msg) || !/\d/.test(msg)) return false;
        // 4 位纯数字留给 easyfrp 的过码答案，避免两插件串台
        if (/^\d{4}$/.test(msg)) return false;

        const c = pending[0];
        c.answer = msg;
        this._log('challenge %s 收到管理员 %s 的答案 %s', c.id, sender, c.answer);
        try {
            if (typeof context.reply === 'function') {
                await context.reply(`✅ 已收到 1ms 过码答案 ${c.answer}，签到继续执行…`);
            }
        } catch (e) { /* 忽略回复失败 */ }
        return false;
    }

    async onEnable(/* db */) {
        if (this._server) return;
        this._server = http.createServer((req, res) => {
            if (req.method === 'POST' && req.url === '/webhook/captcha') {
                this._handleCaptchaPost(req, res);
                return;
            }
            if (req.method === 'GET' && req.url.startsWith('/webhook/captcha/result')) {
                const u = new URL(req.url, 'http://127.0.0.1');
                this._handleCaptchaResult(req, res, u.searchParams);
                return;
            }
            if (req.method === 'POST' && req.url === '/webhook/captcha/answer') {
                this._handleDebugAnswer(req, res);
                return;
            }
            if (req.method === 'GET' && req.url.startsWith('/webhook/captcha/pending')) {
                this._gc();
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
                res.statusCode = 200;
                res.end(JSON.stringify({
                    ok: true,
                    count: this._challenges.size,
                    items: [...this._challenges.values()].map((c) => ({
                        id: c.id, task: c.task, admin: c.admin,
                        answered: c.answer !== null,
                        answer: c.answer,
                        ageSec: Math.round((Date.now() - c.createdAt) / 1000),
                    })),
                }));
                return;
            }
            if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) {
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
                res.statusCode = 200;
                res.end(JSON.stringify({
                    ok: true, plugin: 'onems',
                    admin: this.superAdmin,
                    signTaskId: process.env.ONEMS_TASK_ID || '646',
                    pending: this._challenges ? this._challenges.size : 0,
                    ttlSec: CHALLENGE_TTL_MS / 1000,
                }));
                return;
            }
            res.statusCode = 404;
            res.end(JSON.stringify({ ok: false, error: 'not found' }));
        });
        this._server.on('error', (e) => this._log('server error: %s', e.message));
        this._server.listen(this.port, this.host, () => {
            this._log('HTTP server listening on %s:%s (1ms 人工过码通道)', this.host, this.port);
            this._log('target admin: %s', this.superAdmin || '(none)');
        });
    }

    async onDisable(/* db */) {
        if (this._server) {
            try { this._server.close(); } catch (e) {}
            this._server = null;
            this._log('HTTP server closed');
        }
    }
}

module.exports = OnemsPlugin;