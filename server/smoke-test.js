'use strict';

/** End-to-end Phase 2 check: server + watcher + WebSocket + assets + goals API. */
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
    assert(css.includes('width: 1720px'), 'overlay canvas is not 1720px wide');
    assert(css.includes('height: 210px'), 'overlay canvas is not 210px tall');
    console.log('  OK: /overlay serves the 1720x210 canvas');

    const health = await (await fetch(base + '/health')).json();
    assert(health.watcher.status === 'watching', 'watcher status is ' + health.watcher.status);
    assert(health.watcher.lastTurn === 144, 'health lastTurn is ' + health.watcher.lastTurn);
    console.log('  OK: /health reports watcher and last turn');

    /* ------------------------------------------------------------------ */
    /* Phase 2: left-anchor payload + asset resolution                     */
    /* ------------------------------------------------------------------ */

    assert(first.snapshot.civics.categories.length === 8, 'expected 8 AND2 civic categories');
    assert(first.snapshot.religion.stateReligionKey === 'religion_judaism', 'state religion missing');
    assert(first.snapshot.economy.goldenAge.isActive === true, 'golden age flag missing');
    console.log('  OK: payload carries civics, religion and golden age');

    const assetStatus = await (await fetch(base + '/api/assets')).json();
    assert(assetStatus.ok === true, '/api/assets returned ok=false');

    if (assetStatus.available) {
      assert(assetStatus.assets >= 1000, 'manifest only has ' + assetStatus.assets + ' assets');

      // Every asset the overlay needs for this snapshot must resolve to a URL.
      for (const key of [
        'leader_ataturk',
        'civic_hereditary_rule',
        'civic_standing_army',
        'religion_judaism',
      ]) {
        const url = first.assets[key];
        assert(typeof url === 'string' && url.startsWith('/assets/'), 'no asset URL for ' + key);
        const image = await fetch(base + url);
        assert(image.status === 200, key + ' -> ' + url + ' returned ' + image.status);
        assert(
          (image.headers.get('content-type') || '').includes('image/webp'),
          key + ' is not served as image/webp'
        );
      }

      for (const category of ['leader', 'unit', 'tech', 'building', 'civic', 'religion']) {
        const url = first.assetFallbacks[category];
        assert(typeof url === 'string' && url.startsWith('/assets/fallbacks/'), 'missing fallback URL for ' + category);
        assert((await fetch(base + url)).status === 200, 'fallback ' + category + ' is not served');
      }
      console.log('  OK: manifest resolves leader, civics, religion and fallback URLs');
    } else {
      console.log('  SKIP: no asset manifest yet (run node tools/build-assets.js)');
    }

    /* ------------------------------------------------------------------ */
    /* Phase 2: control panel + goals round-trip                            */
    /* ------------------------------------------------------------------ */

    const controlRes = await fetch(base + '/control');
    const controlHtml = await controlRes.text();
    assert(controlRes.status === 200, '/control returned ' + controlRes.status);
    assert(controlHtml.includes('id="goal-input"'), '/control is missing the strategic goals editor');
    for (const match of controlHtml.matchAll(/(?:src|href)="([^"]+)"/g)) {
      const ref = match[1];
      const asset = await fetch(new URL(ref, base + '/control').toString());
      assert(asset.status === 200, 'control asset ' + ref + ' returned ' + asset.status);
    }
    const controlJs = await fetch(base + '/control/app.js');
    assert(controlJs.status === 200, '/control/app.js returned ' + controlJs.status);
    assert(
      (await controlJs.text()).includes("/api/goals"),
      '/control/app.js does not talk to /api/goals'
    );
    console.log('  OK: /control serves the dashboard and its assets');

    const goalsBefore = await (await fetch(base + '/api/goals')).json();
    assert(goalsBefore.ok === true, 'GET /api/goals returned ok=false');
    assert(goalsBefore.goals && typeof goalsBefore.goals.primaryPlan === 'string', 'goals not loaded');
    assert(goalsBefore.file.endsWith('goals.json'), 'goals file path is ' + goalsBefore.file);
    console.log('  OK: GET /api/goals returns the saved goals document');

    const badRequests = [
      [{ uiOverrides: { pinnedSlide: 99 } }, 'pinnedSlide out of range'],
      [{ manualChyron: 'not-an-array' }, 'manualChyron not an array'],
      [{ uiOverrides: { pinnedSlide: '2abc' } }, 'pinnedSlide not an integer'],
    ];
    for (const [body, label] of badRequests) {
      const res = await fetch(base + '/api/goals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert(res.status === 400, label + ' should be rejected with 400, got ' + res.status);
      const parsed = await res.json();
      assert(parsed.ok === false && typeof parsed.error === 'string', label + ' has no error message');
    }
    const notJson = await fetch(base + '/api/goals', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{ not json',
    });
    assert(notJson.status === 400, 'invalid JSON should be rejected with 400, got ' + notJson.status);
    const arrayBody = await fetch(base + '/api/goals', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '[]',
    });
    assert(arrayBody.status === 400, 'array body should be rejected with 400');
    console.log('  OK: POST /api/goals rejects invalid documents with 400');

    const longPlan = 'A'.repeat(700);
    const postRes = await fetch(base + '/api/goals', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        primaryPlan: longPlan,
        strategicGoals: ['  ' + 'A'.repeat(600) + '  ', '  Second strategic goal  '],
        uiOverrides: { pinnedSlide: 3, pauseRotation: true },
        manualChyron: ['First manual headline', '   ', 'Second manual headline'],
      }),
    });
    assert(postRes.status === 200, 'POST /api/goals returned ' + postRes.status);
    const posted = await postRes.json();
    assert(posted.ok === true, 'POST /api/goals returned ok=false');
    assert(posted.goals.primaryPlan.length === 600, 'primaryPlan was not clamped to 600 chars');
    assert(Array.isArray(posted.goals.strategicGoals) && posted.goals.strategicGoals.length === 2,
      'strategicGoals were not stored'
    );
    assert(posted.goals.uiOverrides.pinnedSlide === 3, 'pinnedSlide was not stored');
    assert(posted.goals.uiOverrides.pauseRotation === true, 'pauseRotation was not stored');
    assert(posted.goals.manualChyron.length === 2, 'blank chyron entries were not dropped');

    const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'goals.json'), 'utf8'));
    assert(onDisk.uiOverrides.pinnedSlide === 3, 'goals.json on disk does not have the pin');
    assert(onDisk.manualChyron.length === 2, 'goals.json on disk is missing chyron items');
    assert(Array.isArray(onDisk.strategicGoals) && onDisk.strategicGoals.length === 2, 'goals.json on disk is missing goals');
    assert(!fs.existsSync(path.join(dataDir, 'goals.json.tmp')), 'temporary goals file was left behind');

    const refetched = await (await fetch(base + '/api/goals')).json();
    assert(refetched.goals.primaryPlan === posted.goals.primaryPlan, 'GET does not reflect the POST');

    await waitFor('broadcast after goals save', () =>
      messages.some(
        (message) =>
          message.type === 'snapshot' &&
          message.goals &&
          message.goals.uiOverrides &&
          message.goals.uiOverrides.pinnedSlide === 3
      )
    );
    console.log('  OK: POST /api/goals persists atomically and broadcasts to the overlay');

    /* ------------------------------------------------------------------ */
    /* Phase 5: HTTP triggers (Stream Deck / AutoHotkey)                   */
    /* ------------------------------------------------------------------ */

    const pinRes = await fetch(base + '/api/slide/pin/2', { method: 'POST' });
    assert(pinRes.status === 200, 'pin endpoint returned ' + pinRes.status);
    const pinned = await pinRes.json();
    assert(pinned.ok && pinned.pinnedSlide === 2, 'pin did not set slide 2');

    const nextRes = await fetch(base + '/api/slide/next', { method: 'POST' });
    assert(nextRes.status === 200, 'next endpoint returned ' + nextRes.status);
    const advanced = await nextRes.json();
    assert(advanced.ok && typeof advanced.advanceNonce === 'number', 'next did not bump nonce');

    const togRes = await fetch(base + '/api/rotation/toggle', { method: 'POST' });
    assert(togRes.status === 200, 'toggle endpoint returned ' + togRes.status);
    const toggled = await togRes.json();
    assert(toggled.ok && typeof toggled.pauseRotation === 'boolean', 'toggle did not flip pause');

    // invalid pin
    const badPin = await fetch(base + '/api/slide/pin/9', { method: 'POST' });
    assert(badPin.status === 400, 'invalid pin should be 400, got ' + badPin.status);

    const goalsAfter = await (await fetch(base + '/api/goals')).json();
    assert(goalsAfter.goals.uiOverrides.pinnedSlide === null, 'next did not unpin');
    assert(goalsAfter.goals.uiOverrides.advanceNonce === advanced.advanceNonce, 'nonce not persisted');
    console.log('  OK: HTTP trigger endpoints (pin/next/toggle) work and persist');

    /* ------------------------------------------------------------------ */
    /* Phase 5: system health strip data                                   */
    /* ------------------------------------------------------------------ */
    const health2 = await (await fetch(base + '/health')).json();
    assert(typeof health2.clients === 'number', 'health missing clients');
    assert(health2.assets && typeof health2.assets.missing === 'number', 'health missing asset count');
    console.log('  OK: /health exposes clients + asset summary for the health strip');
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
    console.log('Phase 2 smoke test PASSED');
    process.exit(0);
  })
  .catch((error) => {
    console.error('Phase 2 smoke test FAILED: ' + error.message);
    process.exit(1);
  });
