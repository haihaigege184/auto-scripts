/** sea3-bot —— 异构框架级冗余第三席（Rosmontis）。与 sea1-bot/sea2-bot 三态互斥。
 *  复用 /root/sea2 同一份 sea.js，仅用 SEA2_CONFIG_PATH 指向 sea3 专属 config。
 *  role/heartbeat 共享全局 /root/sea2/run（三态互斥保证同一时刻只有一个 bot 活着；
 *  sea3SendGate 也依赖全局 role=SEA3_ACTIVE 才放行 sea3 通道，故必须共享而非独立）。
 *  watchdog 在 SEA3_ACTIVE 时停手；切换由 sea3Controller.buildSwitchCommands 控制启停。
 *  扩展：新增框架照抄本文件改 name/config/端口/self_qq，并在 frameworkRegistry 注册即可。
 */
module.exports = {
  apps: [{
    name: 'sea3-bot',
    script: '/root/sea2/sea3-bot.js',
    cwd: '/root/sea2',
    env: {
      SEA2_CONFIG_PATH: '/root/sea2/config.sea3.json',
      SEA2_OWN_QQ: '3878916785',
      SEA2_SERVER_URL: 'http://127.0.0.1:3457',
      SEA2_DEVICE_ID: '52f906ddb691718f0b2b7ac4e4fe2890f3e3776d47306fe19c9cd29b776b6460',
      SEA2_OPS_TOKEN: '1533cb4535c714eaac42216b9e9f69cf',
      WEB_ADMIN_TOKEN: '9ecd0f9b21c8281a225199a0f6ea8817',
      QL_NOTIFY_ADMIN_GROUPS: '942202891'
    }
  }]
};
