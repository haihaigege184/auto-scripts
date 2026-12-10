const fs = require('fs');
const cfg = JSON.parse(fs.readFileSync('/root/sea2/config.json', 'utf-8'));
console.log('config.demo_mode:', JSON.stringify(cfg.demo_mode));
const print = require('/root/sea2/plugins/print');
const inst = new print.PrintPlugin(cfg);
console.log('构造后 demoMode:', JSON.stringify(inst.demoMode));
console.log('构造后 isDemoMode(942202891):', inst.isDemoMode('942202891'));
inst.loadConfig().then(() => {
  console.log('loadConfig 后 demoMode:', JSON.stringify(inst.demoMode));
  console.log('loadConfig 后 isDemoMode(942202891):', inst.isDemoMode('942202891'));
}).catch(e => console.log('ERR', e.message));
