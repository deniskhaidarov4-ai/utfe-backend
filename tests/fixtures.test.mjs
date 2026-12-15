import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  workspaceToLoomGeoJSON,
  reattachLoomOutput,
} from '../frontend/metroAdapter.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.join(here, '..', 'fixtures');

function readFixture(name) {
  return JSON.parse(fs.readFileSync(path.join(fixturesDir, name), 'utf8'));
}

// Same sample workspace as scripts/verify-live.mjs. The request fixture is the
// output of the frontend adapter for this workspace.
function sampleWorkspace() {
  const mk = (name, lat, lon) => ({ name, lat, lon, isWaypoint: false, stopType: 'bus' });
  return {
    stopDatabase: {
      a1: mk('Гостиный двор (нечётная)', 54.7350, 55.9580),
      a2: mk('Гостиный двор (чётная)', 54.7354, 55.9582),
      b: mk('Центральный рынок', 54.7420, 55.9650),
      c: mk('Парк', 54.7500, 55.9400),
    },
    operators: {
      Op: {
        visible: true,
        routes: {
          R1: {
            visible: true,
            color: '#e11a2a',
            stopRefs: [
              { id: 'a1', isEndStop: false },
              { id: 'b', isEndStop: false },
              { id: 'c', isEndStop: false },
            ],
          },
        },
      },
    },
    segmentCache: {},
    segmentOverrides: {},
    stationGroups: [],
    unmergedStops: [],
  };
}

const pointsOf = (fc) => fc.features.filter((f) => f.geometry && f.geometry.type === 'Point');
const linesOf = (fc) => fc.features.filter((f) => f.geometry && f.geometry.type === 'LineString');

test('fixtures/loom-request.json matches the adapter output for the sample workspace', () => {
  const request = readFixture('loom-request.json');
  const expected = workspaceToLoomGeoJSON(sampleWorkspace());
  assert.deepEqual(request.geojson, expected);
  assert.equal(request.tier, 'cloud-free');
  assert.deepEqual(Object.keys(request).sort(), ['geojson', 'tier']);
});

test('request fixture follows the input rules', () => {
  const { geojson } = readFixture('loom-request.json');
  assert.equal(geojson.type, 'FeatureCollection');
  assert.ok(Array.isArray(geojson.features));

  const points = pointsOf(geojson);
  const lines = linesOf(geojson);
  assert.equal(points.length, 3, 'directional pair merges into one canonical stop');
  assert.equal(lines.length, 2);

  const ids = new Set();
  for (const p of points) {
    assert.match(p.properties.station_id, /^cs_[0-9a-f]{16}$/);
    assert.equal(p.properties.id, p.properties.station_id);
    assert.ok(!p.properties.station_id.startsWith('0x'), 'canonical id, not a pointer');
    const [lon, lat] = p.geometry.coordinates;
    assert.ok(lon > 55 && lon < 57 && lat > 54 && lat < 56, 'coordinates are [lon, lat]');
    ids.add(p.properties.station_id);
  }
  for (const l of lines) {
    assert.ok(ids.has(l.properties.from), 'from is a canonical stop id');
    assert.ok(ids.has(l.properties.to), 'to is a canonical stop id');
    assert.ok(l.properties.from < l.properties.to, 'from < to');
    assert.ok(Array.isArray(l.properties.lines) && l.properties.lines.length >= 1);
    for (const line of l.properties.lines) {
      assert.equal(typeof line.id, 'string');
      assert.equal(typeof line.label, 'string');
      assert.match(line.color, /^[0-9a-fA-F]{6}$/, 'color has no leading #');
    }
  }
});

test('response fixture is a valid response for the request fixture', () => {
  const request = readFixture('loom-request.json');
  const response = readFixture('loom-response.json');

  assert.equal(response.type, 'FeatureCollection');
  assert.ok(Array.isArray(response.features));
  assert.equal(response.properties.engine, 'loom');
  assert.deepEqual(response.properties.stage, ['topo', 'loom', 'octi']);
  assert.equal(response.properties.requestedTier, 'cloud-free');
  assert.equal(response.properties.tier, 'cloud-free');
  assert.equal(response.properties.cached, false);

  const inPoints = pointsOf(request.geojson);
  const outPoints = pointsOf(response);
  assert.equal(outPoints.length, inPoints.length);

  const inById = new Map(inPoints.map((p) => [p.properties.station_id, p.properties]));
  for (const p of outPoints) {
    const props = p.properties;
    assert.ok(!String(props.id).startsWith('0x'), 'unstable pointer id must be replaced');
    const src = inById.get(props.station_id);
    assert.ok(src, 'station_id exists in the request');
    assert.equal(props.id, props.station_id);
    assert.equal(props.station_label, src.station_label);
    assert.deepEqual(props.members, src.members);
    assert.ok(p.geometry.coordinates.every(Number.isFinite));
  }
});

test('response fixture keeps canonical edge endpoints and line metadata', () => {
  const request = readFixture('loom-request.json');
  const response = readFixture('loom-response.json');
  const ids = new Set(pointsOf(request.geojson).map((p) => p.properties.station_id));

  const expectedLines = new Map();
  for (const l of linesOf(request.geojson)) {
    expectedLines.set(`${l.properties.from}|${l.properties.to}`, l.properties.lines.map((x) => x.id).sort());
  }

  const outLines = linesOf(response);
  assert.equal(outLines.length, expectedLines.size);

  for (const l of outLines) {
    const from = l.properties.from;
    const to = l.properties.to;
    assert.ok(ids.has(from), 'from remapped to a canonical stop id');
    assert.ok(ids.has(to), 'to remapped to a canonical stop id');
    // LineString id is a LOOM pointer in this contract. Use from/to as identity.
    const key = expectedLines.has(`${from}|${to}`) ? `${from}|${to}` : `${to}|${from}`;
    assert.ok(expectedLines.has(key), `unexpected edge ${from} -> ${to}`);
    const got = (l.properties.lines || []).map((x) => x.id).sort();
    assert.deepEqual(got, expectedLines.get(key), 'line ids survive on the edge');
    for (const line of l.properties.lines) {
      assert.equal(typeof line.label, 'string');
      assert.match(line.color, /^[0-9a-fA-F]{6}$/);
    }
  }
});

test('response fixture edges are octilinear in the conformal planar frame', () => {
  const response = readFixture('loom-response.json');
  const all = linesOf(response).flatMap((f) => f.geometry.coordinates);
  const meanLat = all.reduce((s, c) => s + c[1], 0) / all.length;
  const kx = Math.cos((meanLat * Math.PI) / 180);

  for (const f of linesOf(response)) {
    const c = f.geometry.coordinates;
    assert.ok(c.length >= 2);
    for (let i = 0; i < c.length - 1; i++) {
      const dx = (c[i + 1][0] - c[i][0]) * kx;
      const dy = c[i + 1][1] - c[i][1];
      if (Math.abs(dx) < 1e-12 && Math.abs(dy) < 1e-12) continue;
      const a = Math.atan2(dy, dx) / (Math.PI / 4);
      const dev = Math.abs(a - Math.round(a)) * 45;
      assert.ok(dev < 0.5, `edge bearing deviation ${dev} degrees`);
    }
  }
});

test('adapter reattach keeps the response fixture stable for the renderer', () => {
  const request = readFixture('loom-request.json');
  const response = readFixture('loom-response.json');

  // The frontend router runs this defensive reattach on every backend answer.
  const again = reattachLoomOutput(request.geojson, response);
  assert.equal(again.type, 'FeatureCollection');
  assert.equal(pointsOf(again).length, pointsOf(response).length);
  assert.equal(linesOf(again).length, linesOf(response).length);

  const requestIds = new Set(pointsOf(request.geojson).map((p) => p.properties.station_id));
  for (const p of pointsOf(again)) {
    assert.ok(requestIds.has(p.properties.station_id));
    assert.equal(p.properties.id, p.properties.station_id);
    assert.ok(p.properties.station_label, 'label is present for the renderer');
  }
  for (const l of linesOf(again)) {
    assert.ok(requestIds.has(l.properties.from));
    assert.ok(requestIds.has(l.properties.to));
  }
});
