import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createApp, CONTRACT_VERSION } = require('../server.js');
const { Dispatcher } = require('../src/dispatcher.js');
const { LoomHandler } = require('../src/handlers/loom.js');
const { clampTier, tierConfig } = require('../src/tiers.js');
const { stableStringify } = require('../server.js');

const LOOM_BIN_DIR = process.env.LOOM_BIN_DIR || '/opt/loom/bin';
const hasLoom = ['topo', 'loom', 'octi'].every((b) => fs.existsSync(path.join(LOOM_BIN_DIR, b)));

function toyGeoJSON() {
  const pts = [
    ['s0', 55.90, 54.70, 'Stop 0'],
    ['s1', 55.92, 54.71, 'Stop 1'],
    ['s2', 55.94, 54.72, 'Stop 2'],
    ['s3', 55.93, 54.73, 'Stop 3'],
  ];
  const features = pts.map(([id, lon, lat, label]) => ({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [lon, lat] },
    properties: { id, station_id: id, station_label: label, members: [id], bidirectional: false, routeIds: ['Op||R1'] },
  }));
  const edges = [['s0', 's1'], ['s1', 's2'], ['s1', 's3']];
  for (const [a, b] of edges) {
    const pa = pts.find((p) => p[0] === a);
    const pb = pts.find((p) => p[0] === b);
    features.push({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: [[pa[1], pa[2]], [pb[1], pb[2]]] },
      properties: { id: `e_${a}_${b}`, from: a, to: b, lines: [{ id: 'Op||R1', label: 'R1', color: 'e11a2a' }] },
    });
  }
  return { type: 'FeatureCollection', properties: {}, features };
}

async function withServer(app, fn) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function fakeHandler(run) {
  return { name: 'fake', available: () => true, info: () => ({ name: 'fake', available: true }), run };
}

test('GET / returns the tier advertisement and contractVersion', async () => {
  const app = createApp({ nodeTier: 'cloud-free', corsOrigins: 'https://dev.static.hf.space', loomHandler: fakeHandler(async (g) => g) });
  await withServer(app, async (base) => {
    const res = await fetch(`${base}/`);
    assert.equal(res.status, 200);
    assert.equal(CONTRACT_VERSION, 1);
    assert.deepEqual(await res.json(), { status: 'ok', tier: 'cloud-free', contractVersion: 1 });
  });
});

test('POST /api/octilinearize clamps local-pc to cloud-free and preserves metadata', async () => {
  const app = createApp({ nodeTier: 'cloud-free', corsOrigins: 'https://dev.static.hf.space', loomHandler: fakeHandler(async (g) => ({ ...g, properties: { ...g.properties, engine: 'fake' } })) });
  await withServer(app, async (base) => {
    const res = await fetch(`${base}/api/octilinearize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://dev.static.hf.space' },
      body: JSON.stringify({ geojson: toyGeoJSON(), tier: 'local-pc' }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), 'https://dev.static.hf.space');
    const body = await res.json();
    assert.equal(body.properties.requestedTier, 'local-pc');
    assert.equal(body.properties.tier, 'cloud-free');
    assert.equal(body.properties.engine, 'fake');
  });
});

test('CORS blocks origins outside the allow-list', async () => {
  const app = createApp({ nodeTier: 'cloud-free', corsOrigins: 'https://dev.static.hf.space', loomHandler: fakeHandler(async (g) => g) });
  await withServer(app, async (base) => {
    const res = await fetch(`${base}/api/octilinearize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://huggingface.co' },
      body: JSON.stringify({ geojson: toyGeoJSON(), tier: 'local-pc' }),
    });
    // Server still answers, but without ACAO the browser blocks the body.
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    await res.text();
  });
});

test('local-pc node accepts local-pc and defaults unknown tiers to cloud-free', () => {
  assert.equal(clampTier('local-pc'), process.env.NODE_TIER === 'local-pc' ? 'local-pc' : 'cloud-free');
  const app = createApp({ nodeTier: 'local-pc', loomHandler: fakeHandler(async (g) => g) });
  assert.equal(app.locals.dispatcher.concurrency, 2);
  assert.equal(tierConfig('cloud-free').concurrency, 1);
});

test('POST without geojson returns structured 400', async () => {
  const app = createApp({ nodeTier: 'cloud-free', loomHandler: fakeHandler(async (g) => g) });
  await withServer(app, async (base) => {
    const res = await fetch(`${base}/api/octilinearize`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error.code, 'BAD_REQUEST');
    assert.equal(body.error.message, 'geojson required');
  });
});

test('cache hit avoids running the handler again', async () => {
  let runs = 0;
  const app = createApp({ nodeTier: 'cloud-free', loomHandler: fakeHandler(async (g) => { runs += 1; return g; }) });
  await withServer(app, async (base) => {
    const payload = JSON.stringify({ geojson: toyGeoJSON(), tier: 'local-pc' });
    const opts = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload };
    const r1 = await fetch(`${base}/api/octilinearize`, opts);
    assert.equal((await r1.json()).properties.cached, false);
    const r2 = await fetch(`${base}/api/octilinearize`, opts);
    const b2 = await r2.json();
    assert.equal(b2.properties.cached, true);
    assert.equal(r2.headers.get('x-metro-cache'), 'hit');
    assert.equal(runs, 1);
  });
});

test('rate limiter returns structured 429 with Retry-After', async () => {
  const old = process.env.RATE_LIMIT_PER_MIN;
  process.env.RATE_LIMIT_PER_MIN = '2';
  try {
    const app = createApp({ nodeTier: 'cloud-free', loomHandler: fakeHandler(async (g) => g) });
    await withServer(app, async (base) => {
      const opts = (n) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ geojson: { ...toyGeoJSON(), properties: { n } }, tier: 'cloud-free' }) });
      assert.equal((await fetch(`${base}/api/octilinearize`, opts(1))).status, 200);
      assert.equal((await fetch(`${base}/api/octilinearize`, opts(2))).status, 200);
      const r3 = await fetch(`${base}/api/octilinearize`, opts(3));
      assert.equal(r3.status, 429);
      assert.ok(r3.headers.get('retry-after'));
      const body = await r3.json();
      assert.equal(body.error.code, 'RATE_LIMITED');
      assert.equal(body.error.retryable, true);
    });
  } finally {
    if (old === undefined) delete process.env.RATE_LIMIT_PER_MIN;
    else process.env.RATE_LIMIT_PER_MIN = old;
  }
});

test('dispatcher enforces timeout and concurrency', async () => {
  const d = new Dispatcher({ concurrency: 1, queueMax: 2, timeoutMs: 150 });
  const slow = { run: () => new Promise(() => {}) };
  const fast = { run: async () => 'ok' };
  const p1 = d.enqueue(slow, null, { timeoutMs: 100 });
  const p2 = d.enqueue(fast, null, { timeoutMs: 500 });
  await assert.rejects(p1, (err) => err.code === 'TIMEOUT');
  assert.equal(await p2, 'ok');
  const p3 = d.enqueue(slow, null, { timeoutMs: 50 });
  const p4 = d.enqueue(slow, null, { timeoutMs: 50 });
  const p5 = d.enqueue(slow, null, { timeoutMs: 50 });
  const p6 = d.enqueue(slow, null, { timeoutMs: 50 });
  await assert.rejects(p6, (err) => err.code === 'QUEUE_FULL');
  await assert.rejects(p3, (err) => err.code === 'TIMEOUT');
  await assert.rejects(p4, (err) => err.code === 'TIMEOUT');
  await assert.rejects(p5, (err) => err.code === 'TIMEOUT');
});

test('LOOM handler missing binaries returns structured 503', async () => {
  const app = createApp({ nodeTier: 'cloud-free', loomHandler: new LoomHandler({ binDir: '/nonexistent' }) });
  await withServer(app, async (base) => {
    const res = await fetch(`${base}/api/octilinearize`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ geojson: toyGeoJSON(), tier: 'local-pc' }) });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.error.code, 'LOOM_UNAVAILABLE');
    assert.equal(body.error.retryable, true);
  });
});

test('real LOOM pipeline: labels restored, octilinear output, tier clamped', { skip: !hasLoom }, async () => {
  const app = createApp({ nodeTier: 'cloud-free', loomHandler: new LoomHandler({ binDir: LOOM_BIN_DIR }) });
  await withServer(app, async (base) => {
    const res = await fetch(`${base}/api/octilinearize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ geojson: toyGeoJSON(), tier: 'local-pc' }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    const body = JSON.parse(text);
    assert.equal(body.type, 'FeatureCollection');
    assert.equal(body.properties.requestedTier, 'local-pc');
    assert.equal(body.properties.tier, 'cloud-free');
    assert.equal(body.properties.engine, 'loom');
    const pts = body.features.filter((f) => f.geometry.type === 'Point');
    assert.equal(pts.length, 4);
    for (const p of pts) {
      assert.ok(p.properties.station_id, 'station_id kept');
      assert.ok(p.properties.station_label, 'label restored');
      assert.ok(Array.isArray(p.properties.members), 'custom metadata restored');
      assert.notEqual(p.properties.id.startsWith('0x'), true, 'unstable pointer id replaced');
    }
    // Every output edge must be octilinear (0/45/90 degree bearings) in the
    // local conformal planar frame (longitude scaled by cos(mean lat)), which is
    // what LOOM's Mercator projection and the SVG renderer use.
    const allCoords = body.features.filter((x) => x.geometry.type === 'LineString').flatMap((x) => x.geometry.coordinates);
    const meanLat = allCoords.reduce((s, c) => s + c[1], 0) / Math.max(1, allCoords.length);
    const kx = Math.cos(meanLat * Math.PI / 180);
    for (const f of body.features.filter((x) => x.geometry.type === 'LineString')) {
      const c = f.geometry.coordinates;
      for (let i = 0; i < c.length - 1; i++) {
        const dx = (c[i + 1][0] - c[i][0]) * kx;
        const dy = c[i + 1][1] - c[i][1];
        if (Math.abs(dx) < 1e-12 && Math.abs(dy) < 1e-12) continue;
        const a = Math.atan2(dy, dx) / (Math.PI / 4);
        const dev = Math.abs(a - Math.round(a)) * 45;
        assert.ok(dev < 0.5, `edge bearing deviation ${dev}`);
      }
    }
  });
});
