// ecosystem.sea2-print-server.config.js — 独立本地打印服务（pm2 常驻）
// ------------------------------------------------------------------
// 用途：WEB 打印不依赖 sea2-bot；SEA1/SEA2 双模式均可用。
// 启动：pm2 start ecosystem.sea2-print-server.config.js --only sea2-print-server
// 说明：关键 env 全部显式声明（WEB 打印队列/上传目录 + print 插件运行所需 env，
//       与 ecosystem.sea2-bot.config.js 对齐）。
module.exports = {
  apps: [{
    name: 'sea2-print-server',
    script: './print-server-standalone.js',
    cwd: '/root/sea2',
    // 崩溃自动重启（避免瞬时抖动导致 WEB 打印中断）
    max_restarts: 20,
    restart_delay: 3000,
    env: {
      // WEB 打印队列/上传目录（printServer 默认值兜底，显式声明更稳妥）
      SEA2_PRINT_SERVER_PORT: '13012',
      SEA2_WEBPRINT_QUEUE: '/root/sea2/webprint/queue.json',
      SEA2_WEBPRINT_UPLOADS: '/root/sea2/webprint/uploads',
      // print 插件/激活相关关键 env（与 sea2-bot ecosystem 对齐）
      SEA2_SERVER_URL: 'http://127.0.0.1:3457',
      SEA2_DEVICE_ID: '52f906ddb691718f0b2b7ac4e4fe2890f3e3776d47306fe19c9cd29b776b6460',
      SEA2_OPS_TOKEN: '1533cb4535c714eaac42216b9e9f69cf',
      WEB_ADMIN_TOKEN: '9ecd0f9b21c8281a225199a0f6ea8817',
      SEA2_MAIN_NAPCAT_URL: 'http://127.0.0.1:4000',
      SEA2_MAIN_NAPCAT_TOKEN: 'jDNZrLJBzNJvYNkg',
      SEA2_BACKUP_NAPCAT_URL: 'http://127.0.0.1:3000',
      SEA2_BACKUP_NAPCAT_TOKEN: 'jDNZrLJBzNJvYNkg',
      SEA2_OWN_QQ: '1224720282'
    }
  }]
};
