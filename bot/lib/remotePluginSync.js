'use strict';
/**
 * remotePluginSync.js —— 插件远程加载器（v2：支持子模块 + lib 依赖）
 *
 * 目标（海哥需求）：插件本体代码放服务端，客户端运行时拉取后直接加载，磁盘不留源码。
 *
 * v1 的坑（实测踩到）：只传 index.js → precise/renew/vip 报 `Cannot find module './xxx'`，
 * print 报 `Cannot find module '../../lib/activation-url'`。原因：
 *   1) 插件常有同目录子模块（precise_api.js / baiduRenew.js / vip_core.js）
 *   2) 插件会 require('../../lib/*')，从 tmpfs 位置算会落到不存在的地方
 *
 * v2 修法：
 *   1) 服务端 index 给出每个插件的 files 清单，逐个拉取（不再假设单文件）
 *   2) tmpfs 目录结构镜像 bot 根：<tmp>/plugins/<name>/... + <tmp>/lib -> bot/lib（软链）
 *      这样 `../../lib/x` 正好命中软链
 *
 * 安全边界（如实说明）：
 *   - 能挡：直接拷插件目录、离线批量复制（客户端磁盘无源码，tmpfs 重启即失）
 *   - 挡不住：进程内存 dump（Node 里必然是明文）。要更强只能 native/.node 或服务端代理执行。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SERVER = (process.env.SEAPRO_DIST_URL || 'http://127.0.0.1:13032').replace(/\/+$/, '');
const TOKEN = (process.env.SEAPRO_ADMIN_TOKEN || '').trim();
// 默认 /dev/shm/seapro/plugins（两级，便于同级放 lib 软链）
const TARGET = process.env.SEAPRO_PLUGIN_TMPFS || '/dev/shm/seapro/plugins';
const BOT_ROOT = path.resolve(__dirname, '..');          // /root/seapro/bot

function get(url) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(e); }
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET',
      headers: TOKEN ? { 'x-admin-token': TOKEN } : {},
    }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { b += d; });
      res.on('end', () => resolve(b));
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    req.end();
  });
}
function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }

/** 建 <tmp>/lib -> bot/lib 软链（插件 require('../../lib/*') 依赖它） */
function ensureLibLink() {
  const tmpRoot = path.dirname(TARGET);              // /dev/shm/seapro
  const link = path.join(tmpRoot, 'lib');
  const realLib = path.join(BOT_ROOT, 'lib');
  try {
    if (fs.existsSync(link)) return true;
    if (!fs.existsSync(realLib)) return false;
    fs.symlinkSync(realLib, link, 'dir');
    return true;
  } catch (e) {
    console.log('[pluginSync] lib 软链创建失败：' + (e && e.message));
    return false;
  }
}

async function syncAll() {
  let idx;
  try {
    idx = JSON.parse(await get(SERVER + '/api/plugins-dist/index.json'));
  } catch (e) {
    console.log('[pluginSync] 服务端不可达，回退本地 plugins：' + (e && e.message));
    return { ok: false, fallback: true, reason: String(e && e.message || e) };
  }
  const plugins = (idx && idx.plugins) || [];
  if (!plugins.length) {
    console.log('[pluginSync] 服务端清单为空，回退本地 plugins');
    return { ok: false, fallback: true, reason: 'empty-index' };
  }

  try { fs.mkdirSync(TARGET, { recursive: true }); } catch (e) {
    return { ok: false, fallback: true, reason: 'tmpfs 不可写: ' + e.message };
  }

  // 基类（所有插件 require('../base-plugin.js')）
  try {
    const base = await get(SERVER + '/api/plugins-dist/_base.js');
    fs.writeFileSync(path.join(TARGET, 'base-plugin.js'), base);
  } catch (e) {
    console.log('[pluginSync] base-plugin.js 拉取失败（插件可能全部加载失败）：' + (e && e.message));
  }

  let pulled = 0, skipped = 0, failed = 0, filesTotal = 0;
  for (const p of plugins) {
    if (!p || !p.name) continue;
    try {
      const dst = path.join(TARGET, p.name);
      const dstIdx = path.join(dst, 'index.js');
      // 快速跳过：index.js hash 一致且目录里有文件
      if (fs.existsSync(dstIdx) && sha256(fs.readFileSync(dstIdx, 'utf8')) === p.hash) {
        const list = p.files || ['index.js'];
        const allThere = list.every((f) => fs.existsSync(path.join(dst, f)));
        if (allThere) { skipped++; continue; }
      }
      fs.mkdirSync(dst, { recursive: true });
      const files = p.files && p.files.length ? p.files : ['index.js'];
      for (const f of files) {
        const code = await get(SERVER + '/api/plugins-dist/' + encodeURIComponent(p.name) + '/' + encodeURIComponent(f));
        fs.writeFileSync(path.join(dst, f), code);
        filesTotal++;
      }
      // 校验 index.js
      const mainCode = fs.readFileSync(dstIdx, 'utf8');
      if (sha256(mainCode) !== p.hash) throw new Error('index.js hash 不匹配（传输损坏或被篡改）');
      fs.writeFileSync(path.join(dst, 'package.json'), JSON.stringify({
        name: p.name, version: p.version || '',
        seapro: { name: p.name, remote: true },
      }, null, 2));
      pulled++;
    } catch (e) {
      failed++;
      console.log('[pluginSync] ' + p.name + ' 失败：' + (e && e.message));
    }
  }
  const libOk = ensureLibLink();
  console.log('[pluginSync] 完成 pulled=' + pulled + ' skipped=' + skipped + ' failed=' + failed +
    ' files=' + filesTotal + ' lib=' + (libOk ? 'ok' : 'MISSING') + ' target=' + TARGET);
  return { ok: true, pulled, skipped, failed, files: filesTotal, count: plugins.length };
}

if (require.main === module) {
  syncAll().then((r) => { console.log(JSON.stringify(r)); process.exit(0); }).catch((e) => { console.error(e); process.exit(0); });
}

module.exports = { syncAll, TARGET };
