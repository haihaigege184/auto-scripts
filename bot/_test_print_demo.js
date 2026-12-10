const path = require('path');
const fs = require('fs');
// 模拟 print 插件构造 + loadConfig
const cfgPath = '/root/sea2/config.json';
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
console.log('config.json demo_mode:', JSON.stringify(cfg.demo_mode));
const print = require('/root/sea2/plugins/print');
console.log('导出:', Object.keys(print));
if (print.PrintPlugin) {
  const inst = new print.PrintPlugin({ demo_mode: {}, notify_groups: [], printer: {}, napcat_host: 'x', napcat_port: 1, napcat_token: 'x', superAdmin: '1', developer: '1' });
  console.log('构造后 demoMode:', JSON.stringify(inst.demoMode));
  // 手动 loadConfig
  inst.loadConfig().then(() => {
    console.log('loadConfig 后 demoMode:', JSON.stringify(inst.demoMode));
    console.log('isDemoMode(942202891):', inst.isDemoMode('942202891'));
  }).catch(e => console.log('ERR', e.message));
} else {
  // 导出可能是 getPrintPlugin 工厂
  console.log('用 getPrintPlugin 尝试');
  try {
    const p = print.getPrintPlugin({ demo_mode: {}, notify_groups: [], printer: {}, napcat_host: 'x', napcat_port: 1, napcat_token: 'x', superAdmin: '1', developer: '1' });
    p.loadConfig().then(() => {
      console.log('demoMode:', JSON.stringify(p.demoMode));
      console.log('isDemoMode(942202891):', p.isDemoMode('942202891'));
    });
  } catch(e) { console.log('ERR2', e.message); }
}
