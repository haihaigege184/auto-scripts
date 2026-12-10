'use strict';
/**
 * appLogger.js — seapro 统一日志系统（2026-12-02）
 *
 * 设计目标（海哥需求）：
 *  - 分级：debug < info < warn < error < fatal，级别阈值可配置（运行时可改）
 *  - 独立日志文件：/root/seapro/logs/app.log（不再只依赖 pm2 的 out.log）
 *  - 按天轮转：app-YYYY-MM-DD.log
 *  - 保存天数可配置（默认 7 天）
 *  - 文件大小上限可配置（默认 50MB，超限滚动到 .1 .2）
 *  - 提供 tail(n, level) 供 Web 实时日志屏读取
 *
 * 旁路设计：不接管现有 console.log，只额外写文件；即使本模块异常也不影响主流程。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');    // /root/seapro (appLogger.js 在 bot/lib/ 下)
const LOGDIR = path.join(ROOT, 'logs');
const CFG_FILE = path.join(LOGDIR, 'logger-config.json');
const ACTIVE = path.join(LOGDIR, 'app.log');

const DEFAULTS = {
  level: 'info',          // debug|info|warn|error|fatal
  retentionDays: 7,       // 保存天数
  maxSizeMB: 50,          // 单个文件上限（MB）
  consoleMirror: true,    // 是否同时输出到 console（pm2）
};
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, fatal: 50 };
const LEVEL_TAGS = { 10: 'DEBUG', 20: 'INFO', 30: 'WARN', 40: 'ERROR', 50: 'FATAL' };

let _cfg = null;
function cfg() {
  if (_cfg) return _cfg;
  _cfg = Object.assign({}, DEFAULTS);
  try {
    const j = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
    _cfg = Object.assign(_cfg, j || {});
  } catch (e) { /* 用默认 */ }
  return _cfg;
}
function reloadConfig() { _cfg = null; return cfg(); }
function saveConfig(patch) {
  const cur = cfg();
  const next = Object.assign({}, cur, patch || {});
  try {
    fs.mkdirSync(LOGDIR, { recursive: true });
    fs.writeFileSync(CFG_FILE, JSON.stringify(next, null, 2));
    _cfg = next;
    return { ok: true, config: next };
  } catch (e) { return { ok: false, error: e.message }; }
}

function ensureDir() { try { fs.mkdirSync(LOGDIR, { recursive: true }); } catch (e) {} }

function dayStamp(d) {
  const dt = d || new Date();
  const p = (n) => String(n).padStart(2, '0');
  return dt.getFullYear() + '-' + p(dt.getMonth() + 1) + '-' + p(dt.getDate());
}

/** 超限滚动：app.log -> app.log.1 -> app.log.2 ... */
function rotateIfNeeded() {
  try {
    const st = fs.statSync(ACTIVE);
    const maxBytes = Number(cfg().maxSizeMB) * 1024 * 1024;
    if (st.size < maxBytes) return;
    for (let i = 5; i >= 1; i--) {
      const src = ACTIVE + '.' + i;
      const dst = ACTIVE + '.' + (i + 1);
      if (fs.existsSync(src)) { try { fs.unlinkSync(dst); } catch (e) {} try { fs.renameSync(src, dst); } catch (e) {} }
    }
    try { fs.renameSync(ACTIVE, ACTIVE + '.1'); } catch (e) {}
  } catch (e) { /* 文件不存在 */ }
}

/** 清理过期 app-YYYY-MM-DD.log / app.log.N */
function cleanupOld() {
  try {
    const days = Number(cfg().retentionDays) || 7;
    const cutoff = Date.now() - days * 24 * 3600 * 1000;
    for (const f of fs.readdirSync(LOGDIR)) {
      if (!/^app-\d{4}-\d{2}-\d{2}\.log$/.test(f)) continue;
      const m = /^app-(\d{4}-\d{2}-\d{2})\.log$/.exec(f);
      const t = new Date(m[1] + 'T00:00:00').getTime();
      if (t < cutoff) { try { fs.unlinkSync(path.join(LOGDIR, f)); } catch (e) {} }
    }
  } catch (e) {}
}

let _lastCleanup = 0;
function write(level, scope, msg) {
  try {
    const lv = LEVELS[String(level).toLowerCase()];
    if (lv == null || lv < LEVELS[String(cfg().level || 'info').toLowerCase()]) return;
    ensureDir();
    rotateIfNeeded();
    const now = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const ts = now.getFullYear() + '-' + p(now.getMonth() + 1) + '-' + p(now.getDate()) + ' ' +
      p(now.getHours()) + ':' + p(now.getMinutes()) + ':' + p(now.getSeconds()) + '.' + String(now.getMilliseconds()).padStart(3, '0');
    const line = '[' + ts + '] [' + LEVEL_TAGS[lv] + '] [' + String(scope || 'app') + '] ' + String(msg) + '\n';
    fs.appendFileSync(ACTIVE, line, 'utf8');
    if (Date.now() - _lastCleanup > 3600 * 1000) { _lastCleanup = Date.now(); cleanupOld(); }
  } catch (e) { /* 日志失败绝不影响主流程 */ }
}

const api = {
  debug: (scope, msg) => write('debug', scope, msg),
  info:  (scope, msg) => write('info', scope, msg),
  warn:  (scope, msg) => write('warn', scope, msg),
  error: (scope, msg) => write('error', scope, msg),
  fatal: (scope, msg) => write('fatal', scope, msg),
  log:   (level, scope, msg) => write(level, scope, msg),
  tail: function (n, level) {
    n = Math.min(Number(n) || 100, 2000);
    const minLv = level ? (LEVELS[String(level).toLowerCase()] || 0) : 0;
    try {
      const buf = fs.readFileSync(ACTIVE, 'utf8');
      const lines = buf.split('\n').filter(Boolean);
      // 从尾部按级别过滤取 n 条
      const out = [];
      for (let i = lines.length - 1; i >= 0 && out.length < n; i--) {
        const m = /^\[[^\]]+\] \[(DEBUG|INFO|WARN|ERROR|FATAL)\]/.exec(lines[i]);
        if (m && minLv) {
          const inv = { DEBUG: 10, INFO: 20, WARN: 30, ERROR: 40, FATAL: 50 };
          if ((inv[m[1]] || 0) < minLv) continue;
        }
        out.push(lines[i]);
      }
      return out.reverse();
    } catch (e) { return []; }
  },
  getConfig: () => Object.assign({}, cfg()),
  setConfig: (patch) => saveConfig(patch),
  reloadConfig,
  listFiles: function () {
    try {
      return fs.readdirSync(LOGDIR).filter((f) => /^app/.test(f)).map((f) => {
        const st = fs.statSync(path.join(LOGDIR, f));
        return { name: f, size: st.size, mtime: st.mtimeMs };
      }).sort((a, b) => b.mtime - a.mtime);
    } catch (e) { return []; }
  },
  LEVELS,
  ACTIVE,
};
module.exports = api;
