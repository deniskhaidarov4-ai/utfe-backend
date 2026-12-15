// octilinearSnap.js — client-side octilinear reference implementation.
//
// First-class feature: reference layout, offline fallback, and test oracle.
// Input and output are the same canonical GeoJSON FeatureCollection used by the
// backend (Points + LineStrings with lines metadata). Geometry is [lon, lat].
//
// Algorithm:
//   1. Project to local planar coordinates (scale longitude by cos(mean lat)).
//   2. Snap every edge bearing to the nearest multiple of 45 degrees.
//   3. Alternating projection: enforce each snapped edge constraint exactly
//      (horizontal: same y; vertical: same x; diagonal: dy = +/- dx), with one
//      anchor per connected component pinned to its original position.
//   4. Convert back to [lon, lat]. Every output edge has an octilinear bearing.

const OCTI_ANGLE = Math.PI / 4;
const AXIS_ORDER = [0, 1, 2, 3, 4, 5, 6, 7];

function buildGeometry(geojson) {
  const points = new Map();
  const edges = [];
  const pointFeatures = [];
  const edgeFeatures = [];

  for (const f of (geojson && geojson.features) || []) {
    if (!f || !f.geometry) continue;
    if (f.geometry.type === 'Point') {
      const p = f.properties || {};
      const id = String(p.station_id || p.id || '');
      if (!id) continue;
      points.set(id, { lon: Number(f.geometry.coordinates[0]), lat: Number(f.geometry.coordinates[1]), props: p });
      pointFeatures.push(f);
    } else if (f.geometry.type === 'LineString') {
      const p = f.properties || {};
      const from = String(p.from || '');
      const to = String(p.to || '');
      if (!from || !to) continue;
      edges.push({ from, to, props: p });
      edgeFeatures.push(f);
    }
  }
  return { points, edges, pointFeatures, edgeFeatures };
}

function octiIndex(dx, dy) {
  let a = Math.atan2(dy, dx) / OCTI_ANGLE;
  let k = Math.round(a);
  return ((k % 8) + 8) % 8;
}

function octiUnit(k) {
  const a = k * OCTI_ANGLE;
  return { x: Math.cos(a), y: Math.sin(a) };
}

function componentAnchors(points, edges) {
  const adj = new Map();
  for (const id of points.keys()) adj.set(id, []);
  for (const e of edges) {
    if (!adj.has(e.from) || !adj.has(e.to)) continue;
    adj.get(e.from).push(e.to);
    adj.get(e.to).push(e.from);
  }
  const seen = new Set();
  const roots = [];
  for (const id of [...points.keys()].sort()) {
    if (seen.has(id)) continue;
    let count = 0;
    const stack = [id];
    let best = id;
    seen.add(id);
    while (stack.length) {
      const cur = stack.pop();
      count++;
      if (cur < best) best = cur;
      for (const n of adj.get(cur) || []) {
        if (!seen.has(n)) { seen.add(n); stack.push(n); }
      }
    }
    roots.push(best);
  }
  return { roots, adj };
}

/**
 * Snap a canonical GeoJSON FeatureCollection to octilinear geometry.
 * Returns a new FeatureCollection; input objects are not mutated.
 */
export function snapOctilinear(geojson, options = {}) {
  const { points, edges } = buildGeometry(geojson);
  const ids = [...points.keys()].sort();
  if (ids.length === 0) {
    return { ...geojson, properties: { ...(geojson && geojson.properties), engine: 'client-snap', algorithm: 'octilinear-snap-v1' } };
  }
  const meanLat = ids.reduce((s, id) => s + points.get(id).lat, 0) / ids.length;
  // Local conformal planar coordinates (longitude scaled by cos(lat)). LOOM
  // works in Mercator/projected meters, which is conformal, so snapping here
  // makes the client fallback and the LOOM output agree in the same renderer.
  const kx = Math.max(1e-6, Math.cos(meanLat * Math.PI / 180));
  const orig = new Map();
  const pos = new Map();
  for (const id of ids) {
    const p = points.get(id);
    const x = p.lon * kx;
    const y = p.lat;
    orig.set(id, { x, y });
    pos.set(id, { x, y });
  }

  // Snap bearing for each edge. Store as undirected constraint (from < to).
  const constraints = [];
  const seenEdge = new Set();
  for (const e of edges) {
    if (!pos.has(e.from) || !pos.has(e.to)) continue;
    const a = e.from < e.to ? e.from : e.to;
    const b = e.from < e.to ? e.to : e.from;
    const key = `${a}||${b}`;
    if (seenEdge.has(key)) continue;
    seenEdge.add(key);
    const pa = orig.get(a);
    const pb = orig.get(b);
    const dx = pb.x - pa.x;
    const dy = pb.y - pa.y;
    const k = octiIndex(dx, dy);
    constraints.push({ a, b, k, u: octiUnit(k) });
  }

  const { roots, adj } = componentAnchors(pos, edges);
  void adj;
  const rootSet = new Set(roots);
  // Pin a whole component against drifting; roots stay at original positions.
  // No tether for other nodes: any pull toward original geography would leave a
  // permanent residual on the octilinear constraints.
  const iterations = options.iterations || 4000;
  const tol = options.tolerance || 1e-11;

  for (let iter = 0; iter < iterations; iter++) {
    let maxResidual = 0;
    for (const c of constraints) {
      const pa = pos.get(c.a);
      const pb = pos.get(c.b);
      const dx = pb.x - pa.x;
      const dy = pb.y - pa.y;
      // Normal of the snapped line direction.
      const k = c.k;
      let nx, ny;
      if (k === 0 || k === 4) { nx = 0; ny = 1; }        // horizontal
      else if (k === 2 || k === 6) { nx = 1; ny = 0; }   // vertical
      else { nx = -c.u.y; ny = c.u.x; }                  // diagonal normal
      const r = nx * dx + ny * dy;
      if (Math.abs(r) > maxResidual) maxResidual = Math.abs(r);
      if (Math.abs(r) < 1e-15) continue;
      const wa = rootSet.has(c.a) ? 0 : 1;
      const wb = rootSet.has(c.b) ? 0 : 1;
      const total = wa + wb;
      if (total === 0) continue;
      const ca = wa / total;
      const cb = wb / total;
      pa.x += nx * r * ca;
      pa.y += ny * r * ca;
      pb.x -= nx * r * cb;
      pb.y -= ny * r * cb;
    }
    if (maxResidual < tol) break;
  }

  // Final hard enforcement sweep. For typical line/route networks the system
  // is consistent and the loop above already converged; this sweep removes any
  // last floating-point residue and pins component anchors.
  for (let pass = 0; pass < 32; pass++) {
    let maxResidual = 0;
    for (const c of constraints) {
      const pa = pos.get(c.a);
      const pb = pos.get(c.b);
      const k = c.k;
      const dx = pb.x - pa.x;
      const dy = pb.y - pa.y;
      let nx, ny;
      if (k === 0 || k === 4) { nx = 0; ny = 1; }
      else if (k === 2 || k === 6) { nx = 1; ny = 0; }
      else { nx = -c.u.y; ny = c.u.x; }
      const r = nx * dx + ny * dy;
      if (Math.abs(r) > maxResidual) maxResidual = Math.abs(r);
      const wa = rootSet.has(c.a) ? 0 : 1;
      const wb = rootSet.has(c.b) ? 0 : 1;
      const total = wa + wb;
      if (total === 0 || Math.abs(r) < 1e-15) continue;
      pa.x += nx * r * (wa / total);
      pa.y += ny * r * (wa / total);
      pb.x -= nx * r * (wb / total);
      pb.y -= ny * r * (wb / total);
    }
    for (const id of roots) {
      const p = pos.get(id);
      const o = orig.get(id);
      p.x = o.x;
      p.y = o.y;
    }
    if (maxResidual < 1e-12) break;
  }

  const outFeatures = [];
  for (const f of geojson.features) {
    if (!f || !f.geometry) continue;
    if (f.geometry.type === 'Point') {
      const p = f.properties || {};
      const id = String(p.station_id || p.id || '');
      const pp = pos.get(id) || orig.get(id);
      outFeatures.push({
        ...f,
        geometry: { type: 'Point', coordinates: [pp.x / kx, pp.y] },
        properties: { ...p },
      });
    } else if (f.geometry.type === 'LineString') {
      const p = f.properties || {};
      const from = String(p.from || '');
      const to = String(p.to || '');
      const a = pos.get(from);
      const b = pos.get(to);
      if (!a || !b) { outFeatures.push(f); continue; }
      outFeatures.push({
        ...f,
        geometry: { type: 'LineString', coordinates: [[a.x / kx, a.y], [b.x / kx, b.y]] },
        properties: { ...p },
      });
    } else {
      outFeatures.push(f);
    }
  }

  return {
    ...geojson,
    type: 'FeatureCollection',
    properties: {
      ...(geojson && geojson.properties),
      engine: 'client-snap',
      algorithm: 'octilinear-snap-v1',
      tier: 'client-snap',
    },
    features: outFeatures,
  };
}

/**
 * Max deviation in degrees from an octilinear bearing across all edges,
 * measured in the local conformal planar frame (lon * cos(meanLat), lat) used
 * by the SVG renderer and by LOOM's Mercator projection.
 */
export function maxOctilinearDeviationDeg(geojson) {
  const lines = [];
  let sumLat = 0, nPts = 0;
  for (const f of (geojson && geojson.features) || []) {
    if (!f || !f.geometry) continue;
    if (f.geometry.type === 'Point') {
      sumLat += f.geometry.coordinates[1];
      nPts += 1;
    } else if (f.geometry.type === 'LineString') {
      lines.push(f.geometry.coordinates);
    }
  }
  if (nPts === 0) {
    for (const coords of lines) for (const c of coords) { sumLat += c[1]; nPts += 1; }
  }
  const kx = Math.max(1e-6, Math.cos(((sumLat / Math.max(1, nPts)) || 0) * Math.PI / 180));
  let max = 0;
  for (const coords of lines) {
    for (let i = 0; i < coords.length - 1; i++) {
      const dx = (coords[i + 1][0] - coords[i][0]) * kx;
      const dy = coords[i + 1][1] - coords[i][1];
      if (Math.abs(dx) < 1e-12 && Math.abs(dy) < 1e-12) continue;
      const a = Math.atan2(dy, dx) / OCTI_ANGLE;
      const dev = Math.abs(a - Math.round(a)) * 45;
      if (dev > max) max = dev;
    }
  }
  return max;
}

// Kept for easy reuse by tests and future renderers.
export { octiIndex, octiUnit, AXIS_ORDER };
