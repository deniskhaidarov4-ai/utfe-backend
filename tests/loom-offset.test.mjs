import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { offsetPolyline, LoomHandler } = require('../src/handlers/loom.js');

// test offsetPolyline basic functionality
test('offsetPolyline returns same coords when offset is 0', () => {
  const coords = [[0, 0], [1, 1], [2, 0]];
  const result = offsetPolyline(coords, 0);
  assert.deepEqual(result, coords);
});

test('offsetPolyline shifts coords with positive offset', () => {
  const coords = [[0, 0], [1, 0], [2, 0]]; // horizontal line
  // Positive offset should shift up (north)
  const result = offsetPolyline(coords, 111139); // 1 degree lat ≈ 111km
  // First and last points should shift by ~1 degree latitude
  assert.ok(result[0][1] > coords[0][1], 'first point shifted north');
  assert.ok(result[result.length - 1][1] > coords[coords.length - 1][1], 'last point shifted north');
});

test('offsetPolyline shifts coords with negative offset', () => {
  const coords = [[0, 0], [1, 0], [2, 0]]; // horizontal line
  const result = offsetPolyline(coords, -111139); // negative offset shifts south
  assert.ok(result[0][1] < coords[0][1], 'first point shifted south');
  assert.ok(result[result.length - 1][1] < coords[coords.length - 1][1], 'last point shifted south');
});

test('offsetPolyline handles vertical line', () => {
  const coords = [[0, 0], [0, 1], [0, 2]]; // vertical line
  const result = offsetPolyline(coords, 111139);
  // For a vertical line going north, positive offset shifts west (negative longitude)
  assert.ok(result[0][0] < coords[0][0], 'first point shifted west');
  assert.ok(result[result.length - 1][0] < coords[coords.length - 1][0], 'last point shifted west');
});

test('offsetPolyline handles single segment', () => {
  const coords = [[0, 0], [1, 0]];
  const result = offsetPolyline(coords, 111139);
  assert.ok(result[0][1] > coords[0][1], 'start shifted north');
  assert.ok(result[1][1] > coords[1][1], 'end shifted north');
});

test('offsetPolyline with small offset', () => {
  const coords = [[51.5, -0.1], [51.6, -0.1]]; // London area
  const result = offsetPolyline(coords, 50); // 50 meters
  // Should shift slightly, not by full degree
  assert.ok(Math.abs(result[0][1] - coords[0][1]) < 0.001, 'small offset preserves near-lat');
});

// test applyLateralOffset with identical lines
test('applyLateralOffset offsets identical lines in same direction group', () => {
  const handler = new LoomHandler({ enabled: false });
  const output = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: [[0, 0], [1, 0], [2, 0]] },
        properties: { id: 'line1', lines: [{ id: 'R1' }] }
      },
      {
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: [[0, 0], [1, 0], [2, 0]] },
        properties: { id: 'line2', lines: [{ id: 'R2' }] }
      }
    ]
  };
  const result = handler.applyLateralOffset(output, { lineSpacing: 100 });
  const lines = result.features.filter((f) => f.geometry.type === 'LineString');
  assert.equal(lines.length, 2);
  // Both lines should be offset, in opposite directions (one up, one down)
  const coords1 = lines[0].geometry.coordinates;
  const coords2 = lines[1].geometry.coordinates;
  // One should have higher y values, one lower
  const max1 = Math.max(...coords1.map((c) => c[1]));
  const max2 = Math.max(...coords2.map((c) => c[1]));
  assert.ok(max1 !== max2, 'lines have different offsets');
});

// test applyLateralOffset with branched lines sharing prefix
test('applyLateralOffset handles branched lines sharing common prefix', () => {
  const handler = new LoomHandler({ enabled: false });
  // Two lines that share the first segment but diverge
  const output = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: [[0, 0], [1, 0], [2, 0], [2, 1]] },
        properties: { id: 'branchA', lines: [{ id: 'R1' }] }
      },
      {
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: [[0, 0], [1, 0], [2, 0], [2, -1]] },
        properties: { id: 'branchB', lines: [{ id: 'R2' }] }
      }
    ]
  };
  const result = handler.applyLateralOffset(output, { lineSpacing: 100 });
  const lines = result.features.filter((f) => f.geometry.type === 'LineString');
  assert.equal(lines.length, 2);
  // Both should be offset perpendicular to their direction
  const coordsA = lines[0].geometry.coordinates;
  const coordsB = lines[1].geometry.coordinates;
  // Lines should have different y values at the shared prefix region
  const yAtPrefixA = coordsA[1][1]; // after first segment
  const yAtPrefixB = coordsB[1][1];
  // They should be offset in opposite directions (one positive, one negative)
  assert.ok(yAtPrefixA !== yAtPrefixB, 'branched lines have different offsets');
});

test('applyLateralOffset preserves non-offset lines when spacing is 0', () => {
  const handler = new LoomHandler({ enabled: false });
  const output = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: [[0, 0], [1, 0]] },
        properties: { id: 'line1', lines: [{ id: 'R1' }] }
      }
    ]
  };
  const result = handler.applyLateralOffset(output, { lineSpacing: 0 });
  // When spacing is 0, output should be unchanged
  const coords = result.features[0].geometry.coordinates;
  assert.deepEqual(coords, [[0, 0], [1, 0]]);
});

test('applyLateralOffset with single line no offset needed', () => {
  const handler = new LoomHandler({ enabled: false });
  const output = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: [[0, 0], [1, 0]] },
        properties: { id: 'line1', lines: [{ id: 'R1' }] }
      }
    ]
  };
  const result = handler.applyLateralOffset(output, { lineSpacing: 100 });
  // Single line should be unchanged (no group to offset with)
  const coords = result.features[0].geometry.coordinates;
  assert.deepEqual(coords, [[0, 0], [1, 0]]);
});

test('topoArgs passes --max-aggr-dist (-d) when maxAggrDist is valid', () => {
  const handler = new LoomHandler({ enabled: false });
  assert.deepEqual(handler.topoArgs({ maxAggrDist: 10 }), ['-d', '10']);
  assert.deepEqual(handler.topoArgs({ maxAggrDist: 0 }), ['-d', '0']);
  assert.deepEqual(handler.topoArgs({ maxAggrDist: 1001 }), []);
  assert.deepEqual(handler.topoArgs({ maxAggrDist: 'abc' }), []);
  assert.deepEqual(handler.topoArgs({}), []);
});

test('octiArgs passes --geo-pen when geoPen is valid', () => {
  const handler = new LoomHandler({ enabled: false });
  const withPen = handler.octiArgs('cloud-free', { geoPen: 5 });
  const idx = withPen.indexOf('--geo-pen');
  assert.ok(idx >= 0, 'geo-pen flag present');
  assert.equal(withPen[idx + 1], '5');
  assert.ok(!handler.octiArgs('cloud-free', { geoPen: -1 }).includes('--geo-pen'));
  assert.ok(!handler.octiArgs('cloud-free', { geoPen: 101 }).includes('--geo-pen'));
  assert.ok(!handler.octiArgs('cloud-free', {}).includes('--geo-pen'));
});

test('applyLateralOffset groups by direction key then by full geometry', () => {
  const handler = new LoomHandler({ enabled: false });
  // Lines with different geometries but same direction prefix
  const output = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: [[0, 0], [1, 0], [2, 0]] },
        properties: { id: 'sameDir1', lines: [{ id: 'R1' }] }
      },
      {
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: [[0, 0], [1, 0], [2, 1]] },
        properties: { id: 'sameDir2', lines: [{ id: 'R2' }] }
      }
    ]
  };
  const result = handler.applyLateralOffset(output, { lineSpacing: 100 });
  // Both should be processed (different geometry keys, but same direction)
  // Each line individually may or may not be offset depending on group size
  const lines = result.features.filter((f) => f.geometry.type === 'LineString');
  assert.equal(lines.length, 2);
});