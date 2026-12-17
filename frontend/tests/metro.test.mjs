import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCanonicalStops,
  inspectCanonicalStops,
  workspaceToLoomGeoJSON,
  reattachLoomOutput,
  normalizeStopName,
  haversineMeters,
  stableCanonicalId,
  canonicalHash,
} from '../metroAdapter.js';
import { snapOctilinear, maxOctilinearDeviationDeg } from '../octilinearSnap.js';
import { createMetroRouter, MemoryLRU, candidateRank } from '../metroBackend.js';

function makeStop(name, lat, lon, extra = {}) {
  return { name, lat, lon, isWaypoint: false, stopType: 'bus', population: 100, ...extra };
}

function makeWorkspace(stops, routes, extra = {}) {
  const stopDatabase = {};
  for (const [id, s] of Object.entries(stops)) stopDatabase[id] = s;
  return {
    stopDatabase,
    operators: {
      Op: {
        visible: true,
        routes: Object.fromEntries(Object.entries(routes).map(([name, r]) => [name, {
          visible: true,
          color: r.color || '#e11a2a',
          stopRefs: r.ids.map((id) => ({ id, isEndStop: false })),
        }])),
      },
    },
    segmentCache: {},
    segmentOverrides: {},
    ...extra,
  };
}

test('normalizeStopName strips directional suffixes only', () => {
  assert.equal(normalizeStopName('Гостиный двор (нечётная)'), 'гостиный двор');
  assert.equal(normalizeStopName('Гостиный Двор (чётная)'), 'гостиный двор');
  assert.equal(normalizeStopName('  Ёлкино   (в центр) '), 'елкино');
  assert.equal(normalizeStopName('Парк (им. Горького)'), 'парк (им. горького)');
  assert.equal(normalizeStopName('Школа (в город) (обратно)'), 'школа');
});

test('auto-clustering merges same name within 200m and keeps stable IDs', () => {
  const ws = makeWorkspace({
    s1: makeStop('Улица Ленина (нечётная)', 54.7350, 55.9580),
    s2: makeStop('Улица Ленина (чётная)', 54.7355, 55.9582),
    s3: makeStop('Улица Ленина', 54.7370, 55.9600), // >200m from seed
  }, { R1: { ids: ['s1', 's3'] } });
  const c = buildCanonicalStops(ws);
  assert.equal(c.stats.canonicalStops, 2);
  const merged = c.stops.find((s) => s.members.length === 2);
  assert.deepEqual(merged.members, ['s1', 's2']);
  assert.equal(merged.id, stableCanonicalId(['s2', 's1']));
  assert.equal(c.stops.find((s) => s.id === c.stopToCanonical.s3).members[0], 's3');
  // Reordering input keys does not change the canonical ID.
  const ds2 = {};
  for (const k of Object.keys(ws.stopDatabase).reverse()) ds2[k] = ws.stopDatabase[k];
  const c2 = buildCanonicalStops({ ...ws, stopDatabase: ds2 });
  assert.equal(c2.stops.find((s) => s.members.length === 2).id, merged.id);
});

test('no corridor chaining: a chain of same-name stops does not collapse', () => {
  // 6 stops 100m apart each -> total length 500m > 250m diameter.
  const stops = {};
  for (let i = 0; i < 6; i++) {
    // ~100 m latitude step
    stops['s' + i] = makeStop('Проспект', 54.70 + i * (100 / 111195), 55.95);
  }
  const ws = makeWorkspace(stops, { R1: { ids: Object.keys(stops) } });
  const c = buildCanonicalStops(ws);
  for (const cluster of c.stops) {
    for (let i = 0; i < cluster.members.length; i++) {
      for (let j = i + 1; j < cluster.members.length; j++) {
        const a = ws.stopDatabase[cluster.members[i]];
        const b = ws.stopDatabase[cluster.members[j]];
        assert.ok(haversineMeters(a.lat, a.lon, b.lat, b.lon) <= 250.001, 'cluster diameter guard');
      }
    }
  }
  assert.ok(c.stops.length > 1, 'corridor must not become one cluster');
  assert.ok(c.stops.length < 6, 'some nearby stops should still merge');
});

test('explicit stationGroups and unmergedStops and waypoints', () => {
  const ws = makeWorkspace({
    a: makeStop('Вокзал (нечётная)', 54.735, 55.958),
    b: makeStop('Вокзал (чётная)', 54.7354, 55.9583),
    w: { name: 'Поворот', lat: 54.736, lon: 55.959, isWaypoint: true },
    u: makeStop('Вокзал', 54.7351, 55.9581),
  }, { R1: { ids: ['a', 'w', 'b'] } }, {
    stationGroups: [{ label: 'Вокзал', stopIds: ['a', 'b'] }],
    unmergedStops: ['u'],
  });
  const c = buildCanonicalStops(ws);
  const group = c.stops.find((s) => s.explicitGroup);
  assert.equal(group.label, 'Вокзал');
  assert.deepEqual(group.members, ['a', 'b']);
  assert.ok(Math.abs(group.lat - 54.7352) < 1e-6);
  const wp = c.stops.find((s) => s.members.includes('w'));
  assert.equal(wp.waypoint, true);
  assert.equal(wp.label, '');
  const u = c.stops.find((s) => s.members.includes('u'));
  assert.deepEqual(u.members, ['u']);
});

test('bidirectional metadata from reversed routes and directional members', () => {
  const ws = makeWorkspace({
    a: makeStop('Парк (нечётная)', 54.73, 55.95),
    b: makeStop('Парк (чётная)', 54.7302, 55.9502),
    c: makeStop('Центр', 54.74, 55.96),
  }, {
    Out: { ids: ['a', 'c'] },
    In: { ids: ['c', 'b'] },
  });
  const c = buildCanonicalStops(ws);
  const park = c.stops.find((s) => s.members.length === 2);
  assert.equal(park.bidirectional, true);
  const centre = c.stops.find((s) => s.members.includes('c'));
  assert.equal(centre.routeIds.length, 2);
  assert.equal(centre.directionRefs.some((r) => r.next === park.id), true);
  assert.equal(centre.directionRefs.some((r) => r.prev === park.id), true);
  // Single-direction route endpoint is not marked bidirectional by itself.
  const oneWayWs = makeWorkspace({ x: makeStop('X', 54.73, 55.95), y: makeStop('Y', 54.74, 55.96) }, { R: { ids: ['x', 'y'] } });
  const one = buildCanonicalStops(oneWayWs);
  assert.equal(one.stops[0].bidirectional, false);
  assert.equal(one.stops[0].oneWay, true);
});

test('inspectCanonicalStops is a dry run', () => {
  const ws = makeWorkspace({
    a: makeStop('Мира', 54.73, 55.95),
    b: makeStop('Мира (в центр)', 54.7302, 55.9502),
  }, { R: { ids: ['a', 'b'] } });
  const before = JSON.stringify(ws);
  const inspect = inspectCanonicalStops(ws);
  assert.equal(inspect.stats.canonicalStops, 1);
  assert.equal(inspect.groups.length, 1);
  assert.equal(JSON.stringify(ws), before);
});

test('workspaceToLoomGeoJSON flips coordinates and dedupes undirected segments', () => {
  const ws = makeWorkspace({
    a: makeStop('A', 54.70, 55.90),
    b: makeStop('B', 54.71, 55.91),
  }, {
    Forward: { ids: ['a', 'b'], color: '#e11a2a' },
    Backward: { ids: ['b', 'a'], color: '#1a5fa0' },
  }, {
    segmentCache: {
      'a||b': [[54.70, 55.90], [54.702, 55.905], [54.71, 55.91]],
      'b||a': [[54.71, 55.91], [54.705, 55.905], [54.70, 55.90]],
    },
  });
  const fc = workspaceToLoomGeoJSON(ws);
  const points = fc.features.filter((f) => f.geometry.type === 'Point');
  const lines = fc.features.filter((f) => f.geometry.type === 'LineString');
  assert.equal(points.length, 2);
  assert.equal(lines.length, 1);
  const cA = buildCanonicalStops(ws).stopToCanonical.a;
  const p = points.find((f) => f.properties.station_id === cA);
  assert.deepEqual(p.geometry.coordinates, [55.90, 54.70], 'GeoJSON is [lon, lat]');
  assert.equal(lines[0].properties.from, cA);
  assert.equal(lines[0].properties.lines.length, 2);
  assert.equal(lines[0].geometry.coordinates[0][0], 55.90);
});

test('segment priority: override wins over cache, conflicts pick longer polyline', () => {
  const ws = makeWorkspace({
    a: makeStop('A', 54.70, 55.90),
    b: makeStop('B', 54.71, 55.91),
  }, { R: { ids: ['a', 'b'] } }, {
    segmentCache: { 'a||b': [[54.70, 55.90], [54.705, 55.905], [54.71, 55.91], [54.711, 55.911], [54.71, 55.91]] },
    segmentOverrides: { 'a||b': { path: [[54.70, 55.90], [54.708, 55.909], [54.71, 55.91]] } },
  });
  let lines = workspaceToLoomGeoJSON(ws).features.filter((f) => f.geometry.type === 'LineString');
  assert.equal(lines.length, 1);
  // Override (3 points) must be used even though cache is longer.
  assert.equal(lines[0].geometry.coordinates.length, 3);
  // Two different overrides for opposite directions -> longest wins.
  ws.segmentOverrides = {
    'a||b': { path: [[54.70, 55.90], [54.705, 55.905], [54.71, 55.91]] },
    'b||a': { path: [[54.71, 55.91], [54.707, 55.907], [54.703, 55.903], [54.70, 55.90]] },
  };
  lines = workspaceToLoomGeoJSON(ws).features.filter((f) => f.geometry.type === 'LineString');
  assert.equal(lines[0].geometry.coordinates.length, 4);
});

test('polyline splits at a canonical stop only when within 30m', () => {
  const ws = makeWorkspace({
    a: makeStop('A', 54.70, 55.90),
    b: makeStop('B', 54.70, 55.92),
    near: makeStop('C', 54.70005, 55.91),   // ~3 m from the straight line
    far: makeStop('D', 54.705, 55.91),      // ~550 m away
  }, { R: { ids: ['a', 'b'] } });
  const fc = workspaceToLoomGeoJSON(ws);
  const lines = fc.features.filter((f) => f.geometry.type === 'LineString');
  assert.equal(lines.length, 2, 'split at C');
  const cId = buildCanonicalStops(ws).stopToCanonical.near;
  const aId = buildCanonicalStops(ws).stopToCanonical.a;
  const bId = buildCanonicalStops(ws).stopToCanonical.b;
  const pairs = lines.map((f) => [f.properties.from, f.properties.to].sort().join('||')).sort();
  assert.deepEqual(pairs, [[aId, cId].sort().join('||'), [bId, cId].sort().join('||')].sort());
  // A polyline passing far from D must not split at D.
  ws.segmentOverrides = { 'a||b': { path: [[54.70, 55.90], [54.705, 55.905], [54.70, 55.92]] } };
  const fc2 = workspaceToLoomGeoJSON(ws);
  assert.equal(fc2.features.filter((f) => f.geometry.type === 'LineString').length, 1);
});

test('reattachLoomOutput restores metadata by station_id and remaps pointers', () => {
  const input = workspaceToLoomGeoJSON(makeWorkspace({
    a: makeStop('A', 54.70, 55.90),
    b: makeStop('B', 54.71, 55.91),
  }, { R: { ids: ['a', 'b'], color: '#e11a2a' } }));
  const cId = buildCanonicalStops(makeWorkspace({ a: makeStop('A', 54.70, 55.90), b: makeStop('B', 54.71, 55.91) }, { R: { ids: ['a', 'b'] } })).stopToCanonical.a;
  const dId = buildCanonicalStops(makeWorkspace({ a: makeStop('A', 54.70, 55.90), b: makeStop('B', 54.71, 55.91) }, { R: { ids: ['a', 'b'] } })).stopToCanonical.b;
  const output = {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', geometry: { type: 'Point', coordinates: [55.9, 54.7] }, properties: { id: '0xptr1', station_id: cId, station_label: 'A' } },
      { type: 'Feature', geometry: { type: 'Point', coordinates: [55.91, 54.71] }, properties: { id: '0xptr2', station_id: dId, station_label: 'B' } },
      { type: 'Feature', geometry: { type: 'LineString', coordinates: [[55.9, 54.7], [55.91, 54.71]] }, properties: { id: '0xedge', from: '0xptr1', to: '0xptr2', lines: [{ id: 'Op||R', label: 'R', color: 'e11a2a' }] } },
    ],
  };
  const out = reattachLoomOutput(input, output);
  const pa = out.features.find((f) => f.geometry.type === 'Point' && f.properties.station_id === cId);
  assert.equal(pa.properties.id, cId);
  assert.deepEqual(pa.properties.members, [pa.properties.members[0]]);
  assert.equal(pa.properties.bidirectional, false);
  const e = out.features.find((f) => f.geometry.type === 'LineString');
  assert.equal(e.properties.from, cId);
  assert.equal(e.properties.to, dId);
});

test('client-side octilinear snap produces 45-degree bearings and preserves properties', () => {
  const ws = makeWorkspace({
    a: makeStop('A', 54.70, 55.90),
    b: makeStop('B', 54.71, 55.92),
    c: makeStop('C', 54.72, 55.91),
    d: makeStop('D', 54.73, 55.93),
  }, {
    R1: { ids: ['a', 'b', 'c'], color: '#e11a2a' },
    R2: { ids: ['b', 'd'], color: '#1a5fa0' },
  });
  const input = workspaceToLoomGeoJSON(ws);
  const out = snapOctilinear(input);
  assert.equal(out.features.filter((f) => f.geometry.type === 'Point').length, 4);
  assert.equal(out.features.filter((f) => f.geometry.type === 'LineString').length, 3);
  assert.ok(maxOctilinearDeviationDeg(out) < 0.01, `deviation ${maxOctilinearDeviationDeg(out)}`);
  assert.equal(out.properties.engine, 'client-snap');
  assert.equal(out.properties.tier, 'client-snap');
  const pointIds = out.features.filter((f) => f.geometry.type === 'Point').map((f) => f.properties.station_id).sort();
  assert.deepEqual(pointIds, input.features.filter((f) => f.geometry.type === 'Point').map((f) => f.properties.station_id).sort());
  // Input not mutated.
  assert.notDeepEqual(out.features.find((f) => f.geometry.type === 'Point' && f.properties.station_label === 'B').geometry.coordinates,
    input.features.find((f) => f.geometry.type === 'Point' && f.properties.station_label === 'B').geometry.coordinates);
});

test('client-side snap handles a crossing grid with all edges octilinear', () => {
  const stops = {};
  const gridIds = [];
  for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
    const id = `g${y}_${x}`;
    stops[id] = makeStop(`S${y}_${x}`, 54.70 + y * 0.004 + (x % 2) * 0.0007, 55.90 + x * 0.005 + (y % 2) * 0.0009);
    gridIds.push(id);
  }
  const routes = {};
  for (let y = 0; y < 4; y++) routes['H' + y] = { ids: [0, 1, 2, 3].map((x) => `g${y}_${x}`) };
  for (let x = 0; x < 4; x++) routes['V' + x] = { ids: [0, 1, 2, 3].map((y) => `g${y}_${x}`) };
  const input = workspaceToLoomGeoJSON(makeWorkspace(stops, routes));
  const out = snapOctilinear(input);
  assert.ok(maxOctilinearDeviationDeg(out) < 0.01, `deviation ${maxOctilinearDeviationDeg(out)}`);
});

test('canonical hash is stable across key order and changes with geometry', () => {
  const ws1 = makeWorkspace({ a: makeStop('A', 54.70, 55.90), b: makeStop('B', 54.71, 55.91) }, { R: { ids: ['a', 'b'] } });
  const ws2 = makeWorkspace({ b: makeStop('B', 54.71, 55.91), a: makeStop('A', 54.70, 55.90) }, { R: { ids: ['a', 'b'] } });
  assert.equal(canonicalHash(ws1), canonicalHash(ws2));
  ws2.stopDatabase.b.lat += 0.01;
  assert.notEqual(canonicalHash(ws1), canonicalHash(ws2));
});

function jsonResponse(body, { status = 200, delayMs = 0 } = {}) {
  return new Promise((resolve) => {
    setTimeout(() => resolve({
      ok: status >= 200 && status < 300,
      status,
      async json() { return body; },
    }), delayMs);
  });
}

test('failover: healthy local-a wins; cloud probe still runs but is not needed', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(url);
    if (url.startsWith('https://a.test/')) {
      if (url.endsWith('/')) return jsonResponse({ status: 'ok', tier: 'local-pc' });
      return jsonResponse({ type: 'FeatureCollection', properties: { tier: 'local-pc' }, features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [55.9, 54.7] }, properties: { station_id: 's', id: 's', station_label: 'S' } }] });
    }
    if (url.startsWith('https://b.test/')) return jsonResponse({ status: 'ok', tier: 'local-pc' }, { delayMs: 5 });
    return jsonResponse({ status: 'ok', tier: 'cloud-free' });
  };
  const router = createMetroRouter({
    backends: [
      { id: 'local-a', url: 'https://a.test', kind: 'local' },
      { id: 'local-b', url: 'https://b.test', kind: 'local' },
      { id: 'cloud', url: 'https://c.test', kind: 'cloud' },
    ],
    fetchImpl,
    cache: new MemoryLRU(),
  });
  const ws = makeWorkspace({ a: makeStop('A', 54.70, 55.90), b: makeStop('B', 54.71, 55.91) }, { R: { ids: ['a', 'b'] } });
  const res = await router.getMetroLayout(ws);
  assert.equal(res.backend, 'local-a');
  assert.equal(res.tier, 'local-pc');
  assert.equal(res.fallback, false);
});

test('failover: local down -> local-b -> cloud -> client-snap', async () => {
  const fetchImpl = async (url) => {
    if (url.startsWith('https://a.test/')) throw new Error('connect ECONNREFUSED');
    if (url.startsWith('https://b.test/')) {
      if (url.endsWith('/')) return jsonResponse({ status: 'ok', tier: 'local-pc' });
      return jsonResponse({ error: { code: 'LOOM_UNAVAILABLE' } }, { status: 503 });
    }
    if (url.startsWith('https://c.test/')) {
      if (url.endsWith('/')) return jsonResponse({ error: { code: 'BAD_GATEWAY' } }, { status: 502 });
      return jsonResponse({}, { status: 502 });
    }
    throw new Error('unexpected ' + url);
  };
  const router = createMetroRouter({
    backends: [
      { id: 'local-a', url: 'https://a.test', kind: 'local' },
      { id: 'local-b', url: 'https://b.test', kind: 'local' },
      { id: 'cloud', url: 'https://c.test', kind: 'cloud' },
    ],
    fetchImpl,
    cache: new MemoryLRU(),
    probeTimeouts: { local: 100, cloud: 100 },
    postTimeouts: { localCold: 100, localHealthy: 100, cloudCold: 100, cloudHealthy: 100 },
  });
  const ws = makeWorkspace({ a: makeStop('A', 54.70, 55.90), b: makeStop('B', 54.71, 55.91) }, { R: { ids: ['a', 'b'] } });
  const res = await router.getMetroLayout(ws);
  assert.equal(res.backend, 'client-snap');
  assert.equal(res.fallback, true);
  assert.equal(res.tier, 'client-snap');
  assert.equal(res.geojson.properties.engine, 'client-snap');
  assert.ok(maxOctilinearDeviationDeg(res.geojson) < 0.01);
  assert.ok(res.errors.length >= 2);
});

test('failover: cloud cold start is retried with long timeout and preferred over client snap', async () => {
  const fetchImpl = async (url) => {
    if (url.startsWith('https://a.test/')) throw Object.assign(new Error('timeout'), { name: 'AbortError' });
    if (url.startsWith('https://b.test/')) throw Object.assign(new Error('timeout'), { name: 'AbortError' });
    if (url.startsWith('https://c.test/')) {
      if (url.endsWith('/')) return jsonResponse({ status: 'ok', tier: 'cloud-free' }, { delayMs: 10 });
      return jsonResponse({ type: 'FeatureCollection', properties: { tier: 'cloud-free', requestedTier: 'local-pc' }, features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [55.9, 54.7] }, properties: { station_id: 's', id: 's', station_label: 'S' } }] });
    }
    throw new Error('unexpected');
  };
  const router = createMetroRouter({
    backends: [
      { id: 'local-a', url: 'https://a.test', kind: 'local' },
      { id: 'local-b', url: 'https://b.test', kind: 'local' },
      { id: 'cloud', url: 'https://c.test', kind: 'cloud' },
    ],
    fetchImpl,
    cache: new MemoryLRU(),
    probeTimeouts: { local: 50, cloud: 200 },
    postTimeouts: { localCold: 50, localHealthy: 50, cloudCold: 200, cloudHealthy: 200 },
  });
  const ws = makeWorkspace({ a: makeStop('A', 54.70, 55.90), b: makeStop('B', 54.71, 55.91) }, { R: { ids: ['a', 'b'] } });
  const res = await router.getMetroLayout(ws);
  assert.equal(res.backend, 'cloud');
  assert.equal(res.tier, 'cloud-free');
  assert.equal(res.fallback, false);
  assert.equal(candidateRank('healthy') > candidateRank('cold'), true);
  assert.equal(candidateRank('cold') > candidateRank('down'), true);
});

test('cache hit returns the same layout without new backend calls', async () => {
  let calls = 0;
  const fetchImpl = async (url) => {
    calls += 1;
    if (url.endsWith('/')) return jsonResponse({ status: 'ok', tier: 'local-pc' });
    return jsonResponse({ type: 'FeatureCollection', properties: { tier: 'local-pc' }, features: [] });
  };
  const router = createMetroRouter({
    backends: [{ id: 'local-a', url: 'https://a.test', kind: 'local' }],
    fetchImpl,
    cache: new MemoryLRU(),
  });
  const ws = makeWorkspace({ a: makeStop('A', 54.70, 55.90), b: makeStop('B', 54.71, 55.91) }, { R: { ids: ['a', 'b'] } });
  const first = await router.getMetroLayout(ws);
  const callsAfterFirst = calls;
  const second = await router.getMetroLayout(ws);
  assert.equal(second.cached, true);
  assert.equal(second.backend, first.backend);
  assert.equal(calls, callsAfterFirst);
});

test('request body sends default maxAggrDist and geoPen so parallel branches separate', async () => {
  let postBody = null;
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/')) return jsonResponse({ status: 'ok', tier: 'local-pc' });
    postBody = JSON.parse(init.body);
    return jsonResponse({ type: 'FeatureCollection', properties: { tier: 'local-pc' }, features: [] });
  };
  const router = createMetroRouter({
    backends: [{ id: 'local-a', url: 'https://a.test', kind: 'local' }],
    fetchImpl,
    cache: new MemoryLRU(),
  });
  const ws = makeWorkspace({ a: makeStop('A', 54.70, 55.90), b: makeStop('B', 54.71, 55.91) }, { R: { ids: ['a', 'b'] } });
  await router.getMetroLayout(ws);
  assert.ok(postBody, 'POST was sent');
  assert.equal(postBody.options.maxAggrDist, 10);
  assert.equal(postBody.options.geoPen, 5);
  assert.equal(postBody.geojson.properties.options.maxAggrDist, 10);
  assert.equal(postBody.geojson.properties.options.geoPen, 5);
});

test('caller options override default layout options in the request body', async () => {
  let postBody = null;
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/')) return jsonResponse({ status: 'ok', tier: 'local-pc' });
    postBody = JSON.parse(init.body);
    return jsonResponse({ type: 'FeatureCollection', properties: { tier: 'local-pc' }, features: [] });
  };
  const router = createMetroRouter({
    backends: [{ id: 'local-a', url: 'https://a.test', kind: 'local' }],
    fetchImpl,
    cache: new MemoryLRU(),
  });
  const ws = makeWorkspace({ a: makeStop('A', 54.70, 55.90), b: makeStop('B', 54.71, 55.91) }, { R: { ids: ['a', 'b'] } });
  await router.getMetroLayout(ws, { options: { maxAggrDist: 25, geoPen: 2 } });
  assert.equal(postBody.options.maxAggrDist, 25);
  assert.equal(postBody.options.geoPen, 2);
});
