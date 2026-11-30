'use strict';

/** End-to-end Phase 1 check: server + watcher + WebSocket + mock snapshot. */
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const REPO = path.resolve(__dirname, '..');
const MOCKS = path.join(REPO, 'mocks');

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(label, predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const result = await predicate();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await sleep(40);
  }
  throw new Error('Timed out waiting for ' + label + (lastError ? ': ' + lastError.message : ''));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

async function main() {
  assert(typeof WebSocket === 'function', 'Node 18+ with global WebSocket is required');
  const tmpBase = fs.existsSync('/tmp/opencode') ? '/tmp/opencode' : os.tmpdir();
  const tmpRoot = fs.mkdtempSync(path.join(tmpBase, 'civ4-info-bar-smoke-'));
  const dataDir = path.join(tmpRoot, 'live-data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.copyFileSync(path.join(MOCKS, 'gamestate.json'), path.join(dataDir, 'gamestate.json'));
  fs.copyFileSync(path.join(MOCKS, 'goals.json'), path.join(dataDir, 'goals.json'));

  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, [
    'index.js',
    '--data-dir', dataDir,
    '--host', '127.0.0.1',
    '--port', String(port),
    '--interval', '100',
    '--debounce', '60',
  ], { cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk.toString(); });
  child.stderr.on('data', (chunk) => { logs += chunk.toString(); });

  let socket = null;
  try {
    await waitFor('server health', async () => {
      const res = await fetch(base + '/health');
      if (!res.ok) return false;
      const body = await res.json();
      return body.ok === true;
    });

    const messages = [];
    socket = new WebSocket('ws://127.0.0.1:' + port + '/ws');
    socket.addEventListener('message', (event) => messages.push(JSON.parse(String(event.data))));
    await waitFor('initial WebSocket snapshot', () =>
      messages.some((message) => message.type === 'snapshot')
    );

    const first = messages.filter((message) => message.type === 'snapshot')[0];
    assert(first.type === 'snapshot', 'expected snapshot message, got ' + first.type);
    assert(first.snapshot.meta.turn === 143, 'expected mock turn 143');
    assert(first.snapshot.identity.leaderName === 'Atatürk', 'accented name was corrupted');
    assert(first.snapshot.identity.civKey === 'civ_ottoman', 'civ key mismatch');
    assert(first.goals && first.goals.primaryPlan, 'goals.json was not merged');
    assert(first.status.clients === 1, 'client count missing from payload');
    console.log('  OK: server, watcher and WebSocket deliver the accented mock snapshot');

    const updated = JSON.parse(fs.readFileSync(path.join(dataDir, 'gamestate.json'), 'utf8'));
    updated.meta.turn = 144;
    updated.meta.yearText = '9900 BC';
    fs.writeFileSync(path.join(dataDir, 'gamestate.json'), JSON.stringify(updated, null, 2));
    await waitFor('rebroadcast after file change', () =>
      messages.some((message) => message.type === 'snapshot' && message.snapshot.meta.turn === 144)
    );
    console.log('  OK: polling watcher detects a new turn and rebroadcasts');

    const overlay = await fetch(base + '/overlay');
    const html = await overlay.text();
    assert(overlay.status === 200, '/overlay returned ' + overlay.status);
    assert(html.includes('id="bar"'), '/overlay is missing the bar element');
    assert(!/(?:src|href)="\.\//.test(html), 'overlay uses relative asset URLs that break at /overlay');
    for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
      const ref = match[1];
      const resolved = new URL(ref, base + '/overlay');
      const asset = await fetch(resolved.toString());
      assert(
        asset.status === 200,
        'overlay asset ' + ref + ' resolves to ' + resolved.pathname + ' but returned ' + asset.status
      );
    }
    const cssRes = await fetch(base + '/overlay/styles.css');
    const css = await cssRes.text();
    assert(cssRes.status === 200, '/overlay/styles.css returned ' + cssRes.status);
    assert(css.includes('width: 2400px'), 'overlay canvas is not 2400px wide');
    assert(css.includes('height: 320px'), 'overlay canvas is not 320px tall');
    console.log('  OK: /overlay serves the 2400x320 canvas');

    const health = await (await fetch(base + '/health')).json();
    assert(health.watcher.status === 'watching', 'watcher status is ' + health.watcher.status);
    assert(health.watcher.lastTurn === 144, 'health lastTurn is ' + health.watcher.lastTurn);
    console.log('  OK: /health reports watcher and last turn');
  } catch (error) {
    console.error(logs);
    throw error;
  } finally {
    if (socket && socket.readyState === WebSocket.OPEN) socket.close();
    child.kill('SIGTERM');
    await Promise.race([
      new Promise((resolve) => child.once('exit', resolve)),
      sleep(2000).then(() => child.kill('SIGKILL')),
    ]);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main()
  .then(() => {
    console.log('Phase 1 smoke test PASSED');
    process.exit(0);
  })
  .catch((error) => {
    console.error('Phase 1 smoke test FAILED: ' + error.message);
    process.exit(1);
  });
