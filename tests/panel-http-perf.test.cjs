'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { test } = require('node:test');

const WORKTREE = path.resolve(__dirname, '..');
const HTTP_SERVER_PATH = path.join(WORKTREE, 'src', 'utils', 'panel', 'httpServer.ts');

function runServerChild(body) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-panel-http-'));
  const nodeModulesLink = path.join(tmpDir, 'node_modules');
  fs.symlinkSync(path.join(WORKTREE, 'node_modules'), nodeModulesLink, 'dir');
  fs.writeFileSync(
    path.join(tmpDir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'es2022',
        module: 'commonjs',
        moduleResolution: 'bundler',
        esModuleInterop: true,
        baseUrl: '.',
        paths: {
          '@utils/*': [path.join(WORKTREE, 'src', 'utils', '*')],
          'lowdb/node': [path.join(WORKTREE, 'src', 'utils', 'lowdbNodeCompat.ts')],
          '*': [path.join(WORKTREE, '*')],
        },
      },
    }),
  );

  const script = `
    'use strict';
    const http = require('node:http');
    const net = require('node:net');
    const assert = require('node:assert/strict');
    const mod = require(${JSON.stringify(HTTP_SERVER_PATH)});

    async function freePort() {
      return await new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => {
          const port = srv.address().port;
          srv.close(() => resolve(port));
        });
      });
    }

    function request(opts, chunks) {
      return new Promise((resolve, reject) => {
        const req = http.request(opts, (res) => {
          const bufs = [];
          res.on('data', (c) => bufs.push(c));
          res.on('end', () => {
            const buf = Buffer.concat(bufs);
            resolve({ status: res.statusCode, headers: res.headers, buf, text: buf.toString('utf8') });
          });
        });
        req.on('error', reject);
        if (chunks) {
          for (const c of chunks) req.write(c);
        }
        req.end();
      });
    }

    const keepAliveTimer = setInterval(() => {}, 500);
    const watchdog = setTimeout(() => {
      console.error('CHILD_TIMEOUT: body did not settle within 15s');
      process.exit(2);
    }, 15000);

    (async () => {
      const port = await freePort();
      await mod.startHttpServer('127.0.0.1', port);
      try {
        ${body}
      } finally {
        await mod.stopHttpServer();
      }
    })().then(
      () => { clearInterval(keepAliveTimer); clearTimeout(watchdog); console.log('CHILD_OK'); process.exit(0); },
      (err) => {
        clearInterval(keepAliveTimer); clearTimeout(watchdog);
        console.error('CHILD_FAIL:', err && err.stack ? err.stack : String(err));
        process.exit(1);
      },
    );
  `;

  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['-r', 'tsconfig-paths/register', '-r', path.join(WORKTREE, 'scripts/esbuild-register.cjs'), '-e', script],
      {
        cwd: tmpDir,
        env: { ...process.env, TMPDIR: os.tmpdir() },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, 30_000);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      fs.rmSync(tmpDir, { recursive: true, force: true });
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      fs.rmSync(tmpDir, { recursive: true, force: true });
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function assertChildPassed(res) {
  assert.equal(
    res.code,
    0,
    `child exited with code=${res.code} signal=${res.signal}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assert.ok(res.stdout.includes('CHILD_OK'), `missing CHILD_OK marker:\n${res.stdout}\n${res.stderr}`);
}

test('stopHttpServer closes promptly with idle keep-alive sockets in agent pool', async () => {
  const res = await runServerChild(`
    const agent = new http.Agent({ keepAlive: true, maxSockets: 4 });
    try {
      const health = await request({ host: '127.0.0.1', port, path: '/api/health', method: 'GET', agent });
      assert.equal(health.status, 200, 'health status: ' + health.text);

      const outcome = await Promise.race([
        mod.stopHttpServer().then(() => 'stopped'),
        new Promise((r) => setTimeout(() => r('timeout'), 1200)),
      ]);
      assert.equal(outcome, 'stopped', 'stopHttpServer did not resolve within 1200ms with idle keep-alive socket');
      assert.equal(mod.isHttpRunning(), false, 'isHttpRunning should be false after stop');
    } finally {
      agent.destroy();
    }
  `);
  assertChildPassed(res);
});

test('readBody accepts ~1.5MB multibyte JSON and returns HTTP 413 (not 500/reset) for >2MB', async () => {
  const res = await runServerChild(`
    const agent = new http.Agent({ keepAlive: true, maxSockets: 4 });
    try {
      const smallPayload = JSON.stringify({ initData: '你'.repeat(500000) });
      const smallBytes = Buffer.byteLength(smallPayload, 'utf8');
      assert.ok(smallBytes > 1_400_000 && smallBytes < 2_000_000, 'expected ~1.5MB body, got ' + smallBytes);
      const okRes = await request({
        host: '127.0.0.1', port, path: '/api/auth/telegram', method: 'POST', agent,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(smallPayload) },
      }, [Buffer.from(smallPayload)]);
      assert.notEqual(okRes.status, 413, '1.5MB body must not be rejected as too large');
      assert.notEqual(okRes.status, 500, '1.5MB valid JSON must not cause 500: ' + okRes.text);
      const okJson = JSON.parse(okRes.text);
      assert.ok(okJson && typeof okJson === 'object', 'expected JSON object response');

      const bigStr = 'x'.repeat(2.3 * 1024 * 1024);
      const bigPayload = Buffer.from(JSON.stringify({ initData: bigStr }));
      const partSize = 64 * 1024;
      const chunks = [];
      for (let off = 0; off < bigPayload.length; off += partSize) {
        chunks.push(bigPayload.subarray(off, Math.min(off + partSize, bigPayload.length)));
      }
      const bigRes = await request({
        host: '127.0.0.1', port, path: '/api/auth/telegram', method: 'POST', agent,
        headers: { 'Content-Type': 'application/json', 'Content-Length': bigPayload.length },
      }, chunks);
      assert.equal(bigRes.status, 413, 'expected HTTP 413 for >2MB body, got ' + bigRes.status + ': ' + bigRes.text);
      const bigJson = JSON.parse(bigRes.text);
      assert.equal(typeof bigJson.error, 'string');
      assert.match(bigJson.error, /too large/i);
    } finally {
      agent.destroy();
    }
  `);
  assertChildPassed(res);
});

test('serves self-hosted material-icons-round.woff2 with font/woff2 MIME', async () => {
  const res = await runServerChild(`
    const fontRes = await request({ host: '127.0.0.1', port, path: '/fonts/material-icons-round.woff2', method: 'GET' });
    assert.equal(fontRes.status, 200, 'font status');
    assert.ok(fontRes.headers['content-type'].startsWith('font/woff2'), 'content-type was ' + fontRes.headers['content-type']);
    assert.equal(fontRes.buf.subarray(0, 4).toString('hex'), '774f4632', 'expected wOF2 magic bytes, got ' + fontRes.buf.subarray(0, 4).toString('hex'));
  `);
  assertChildPassed(res);
});
