try {
  const p = require('/root/sea2/plugins/print');
  console.log('OK printFile type:', typeof p.printFile);
  console.log('keys:', Object.keys(p).slice(0, 20).join(','));
} catch (e) {
  console.log('ERR:', e.message);
  console.log('STACK:', (e.stack || '').split('\n').slice(0, 12).join('\n'));
}
