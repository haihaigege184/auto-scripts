module.exports = {
  apps: [{
    name: 'sea2-bot',
    script: './sea.js',
    cwd: '/root/sea2',
    env: {
      SEA2_SERVER_URL: 'http://127.0.0.1:3457',
      SEA2_DEVICE_ID: '52f906ddb691718f0b2b7ac4e4fe2890f3e3776d47306fe19c9cd29b776b6460',
      SEA2_OPS_TOKEN: '1533cb4535c714eaac42216b9e9f69cf',
      WEB_ADMIN_TOKEN: '9ecd0f9b21c8281a225199a0f6ea8817',
      SEA2_MAIN_NAPCAT_URL: 'http://127.0.0.1:4000',
      SEA2_MAIN_NAPCAT_TOKEN: 'jDNZrLJBzNJvYNkg',
      SEA2_BACKUP_NAPCAT_URL: 'http://127.0.0.1:3000',
      SEA2_BACKUP_NAPCAT_TOKEN: 'jDNZrLJBzNJvYNkg',
      SEA2_OWN_QQ: '1224720282',
      QL_NOTIFY_ADMIN_GROUPS: '942202891'
    }
  }]
};
