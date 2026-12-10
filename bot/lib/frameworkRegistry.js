'use strict';
/**
 * frameworkRegistry.js —— 框架注册表（三态互斥 + 可扩展，为后续更多框架预留）
 *
 * 设计目标（海哥 2026-11-23 定调）：
 *   - 所有"按框架角色分叉"的逻辑（切换命令 / 判活 / 端口 / 账号探测）集中在这里，
 *     不再散落在 qr-server / sea3Controller 里硬编码 if(role==='SEA1_ACTIVE')...
 *   - 新增框架（如 SEA4）只需在 FRAMEWORKS 里加一项 + 配一个 config/ecosystem，
 *     切换命令、三态互斥、在岗判活、连接指示器全部自动适配，无需改逻辑代码。
 *
 * 字段说明：
 *   role         框架角色标识（写进 framework.role 文件）
 *   service      pm2 进程名（切换时 start/stop 的对象）
 *   script       该框架 bot 的入口脚本绝对路径（判"进程是否存活"用）
 *   wsPort       OneBot11 反向 WS 端口（连接指示器 ss 探测用）
 *   heartbeat    心跳文件（env 名 + 默认路径）
 *   health       通道健康判据类型：
 *                  'napcat-main'   → 看 heartbeat.mainOk
 *                  'napcat-backup' → 看 heartbeat.backupOk
 *                  'sea3'          → 看 sea3-state.json 的 healthy（容器/账号/桥接三层）
 *                  （新增异构框架时在此加新类型，判活处统一扩展）
 *   napcat       账号在线探测目标（null = 该框架不用 NapCat，账号态取自身状态文件）
 *   dockerStart  切换前需拉起的容器（null = 无）
 *   ecosystem    pm2 未注册该 app 时用于启动注册的 ecosystem 路径（可选）
 */

const FRAMEWORKS = [
  {
    role: 'SEA1_ACTIVE',
    service: 'sea1-bot',
    script: '/root/sea1/sea.js',
    wsPort: 9092,
    heartbeat: { env: 'SEA1_HEARTBEAT_FILE', def: '/root/sea1/run/heartbeat.json' },
    health: 'napcat-backup',
    napcat: {
      urlEnv: 'SEA2_BACKUP_NAPCAT_URL', urlDef: 'http://127.0.0.1:3000',
      tokenEnv: 'SEA2_BACKUP_NAPCAT_TOKEN', tokenDef: '',
    },
    dockerStart: null,
  },
  {
    role: 'SEA2_ACTIVE',
    service: 'sea2-bot',
    script: '/root/sea2/sea.js',
    wsPort: 9093,
    heartbeat: { env: 'SEA2_HEARTBEAT_FILE', def: '/root/sea2/run/heartbeat.json' },
    health: 'napcat-main',
    // 注：url/token 仅用于"该框架是否需要探 NapCat"的语义判断；
    // 实际探测仍用 qr-server 自己的 NAPCAT_HTTP_URL/TOKEN（含 ops.env 动态加载，registry 读不到）。
    napcat: {
      urlEnv: 'NAPCAT_HTTP_URL', urlDef: 'http://127.0.0.1:4000',
      tokenEnv: 'NAPCAT_HTTP_TOKEN', tokenDef: '',
    },
    dockerStart: null,
  },
  {
    role: 'SEA3_ACTIVE',
    service: 'sea3-bot',
    script: '/root/sea2/sea3-bot.js',
    wsPort: 9094,
    // sea3-bot 与 sea2-bot 共享全局 heartbeat（三态互斥保证同一时刻只有一个 bot 活着）
    heartbeat: { env: 'SEA2_HEARTBEAT_FILE', def: '/root/sea2/run/heartbeat.json' },
    health: 'sea3',
    napcat: null,          // sea3 不用 NapCat；账号态取 sea3-state.json 的 account_online
    dockerStart: 'sea3-rosmontis',
    // [TRIADIC+] 该框架可能从未注册到 pm2（首次切换时按名字 start 会静默失败），
    // 提供 ecosystem 路径：pm2 里查不到该 app 时用它启动注册。
    ecosystem: '/root/sea2/sea3-bot.ecosystem.config.js',
  },
  // ==== 未来扩展位（示例，正式接入时取消注释并补 config/ecosystem）====
  // {
  //   role: 'SEA4_ACTIVE', service: 'sea4-bot', script: '/root/sea4/sea.js',
  //   wsPort: 9095, heartbeat: { env: 'SEA4_HEARTBEAT_FILE', def: '/root/sea4/run/heartbeat.json' },
  //   health: 'sea4', napcat: null, dockerStart: 'sea4-container',
  // },
];

const DEFAULT_ROLE = 'SEA2_ACTIVE';

/** 取某角色定义；未知角色回落到 SEA2（保持既有"以主框架为准"的语义） */
function get(role) {
  return FRAMEWORKS.find((f) => f.role === role)
    || FRAMEWORKS.find((f) => f.role === DEFAULT_ROLE)
    || FRAMEWORKS[0];
}

/** 全部框架（副本，防外部改内部表） */
function all() { return FRAMEWORKS.map((f) => Object.assign({}, f)); }

/** 除某角色外的其他框架（三态互斥时用于"停掉其余"） */
function others(role) { return FRAMEWORKS.filter((f) => f.role !== role).map((f) => Object.assign({}, f)); }

/** 角色是否已注册（未知角色 fail-closed 用） */
function has(role) { return FRAMEWORKS.some((f) => f.role === role); }

/** 解析某框架的心跳文件路径（尊重 env 覆盖） */
function heartbeatFile(role) {
  const fw = get(role);
  return process.env[fw.heartbeat.env] || fw.heartbeat.def;
}

/** 解析某框架的 NapCat 探测目标（url/token；不用 NapCat 的框架返回 null） */
function napcatTarget(role) {
  const fw = get(role);
  if (!fw.napcat) return null;
  return {
    url: process.env[fw.napcat.urlEnv] || fw.napcat.urlDef,
    token: process.env[fw.napcat.tokenEnv] || fw.napcat.tokenDef,
  };
}

module.exports = {
  FRAMEWORKS, DEFAULT_ROLE,
  get, all, others, has, heartbeatFile, napcatTarget,
};
