'use strict';
// Simulate plugin hot-reload against the store layer: purge require.cache for
// the helper and re-require, then keep using old and new handles.
const path = require('path');
const fs = require('fs');
const os = require('os');
const helperPath = path.join(__dirname, '..', 'src', 'utils', 'lowdbStore.ts');

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reload-repro-'));
  const file = path.join(dir, 's.json');
  let mod = require(helperPath);
  const a = await mod.openStore(file, { cache: { c1: { msgs: [1, 2] } }, sv: {} });
  a.data.cache.c1.msgs.push(3);
  await a.write();
  const heldProxy = a.data.cache.c1;
  for (let gen = 0; gen < 3; gen++) {
    delete require.cache[require.resolve(helperPath)];
    mod = require(helperPath);
    const b = await mod.openStore(file, { cache: {} });
    console.log('gen', gen, 'same store:', b === a);
    console.log('keys:', Object.keys(b.data).join(','));
    console.log('json:', JSON.stringify(b.data).slice(0, 60));
    b.data.cache.c1.msgs.push(4 + gen);
    b.data.sv = Object.fromEntries([['x', heldProxy]]);
    await b.write();
    console.log('after write msgs:', JSON.stringify(b.data.cache.c1.msgs));
  }
  const c = await mod.openStore(file, { cache: {} });
  console.log('final:', JSON.stringify(c.data).slice(0, 120));
  c.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('RELOAD-REPRO-OK');
}
main().catch((e) => { console.error('REPRO-FAIL', e); process.exit(1); });