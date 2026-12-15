#!/usr/bin/env node
// Live verification against a deployed backend (default: prod Render).
// Usage:
//   node scripts/verify-live.mjs
//   BACKEND_URL=https://utfe-backend-dev.onrender.com node scripts/verify-live.mjs
//   TARGET_ENV=dev BACKEND_URL=http://127.0.0.1:7870 node scripts/verify-live.mjs
// No secrets are needed. Render free cold start can take ~50 s, so timeouts are long.
//
// Origin checks match the target backend:
//   prod backend: prod Space origin allowed, dev Space origin blocked
//   dev backend:  dev Space origin allowed, prod Space origin blocked
// The target env is guessed from the BACKEND_URL hostname: a "dev" label,
// such as utfe-backend-dev.onrender.com, means dev. TARGET_ENV overrides it.

import { workspaceToLoomGeoJSON } from '../frontend/metroAdapter.js';

const BASE = (process.env.BACKEND_URL || 'https://utfe-backend.onrender.com').replace(/\/+$/, '');
const DEV_ORIGIN = process.env.DEV_ORIGIN || 'https://dhyder-ufa-transit-flow-estimation-dev.static.hf.space';
const PROD_ORIGIN = process.env.PROD_ORIGIN || 'https://dhyder-ufa-transit-flow-estimation.static.hf.space';
const TIMEOUT_MS = Number(process.env.VERIFY_TIMEOUT_MS || 90000);

function detectTargetEnv(baseUrl) {
  const override = (process.env.TARGET_ENV || '').trim().toLowerCase();
  if (override === 'dev' || override === 'prod') return override;
  let host = '';
  try { host = new URL(baseUrl).hostname; } catch (_) {}
  return /(^|[.-])dev([.-]|$)/.test(host) ? 'dev' : 'prod';
}

const TARGET_ENV = detectTargetEnv(BASE);
const ALLOWED_ORIGIN = TARGET_ENV === 'dev' ? DEV_ORIGIN : PROD_ORIGIN;
const BLOCKED_ORIGIN = TARGET_ENV === 'dev' ? PROD_ORIGIN : DEV_ORIGIN;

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
          R1: { visible: true, color: '#e11a2a', stopRefs: [{ id: 'a1', isEndStop: false }, { id: 'b', isEndStop: false }, { id: 'c', isEndStop: false }] },
        },
      },
    },
    segmentCache: {},
    segmentOverrides: {},
    stationGroups: [],
    unmergedStops: [],
  };
}

async function timedFetch(url, init, timeoutMs = TIMEOUT_MS) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(url, { ...init, signal: c.signal });
    return { res, elapsedMs: Date.now() - started };
  } finally {
    clearTimeout(t);
  }
}

async function main() {
  let failures = 0;
  const check = (name, ok, detail) => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
    if (!ok) failures += 1;
  };
  console.log(`Target: ${BASE} (env=${TARGET_ENV}, allowed origin=${ALLOWED_ORIGIN}, blocked origin=${BLOCKED_ORIGIN})`);

  // 1. GET / advertises node tier. Retry once on cold start timeout.
  let health = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { res, elapsedMs } = await timedFetch(`${BASE}/`);
      const data = await res.json();
      health = { status: res.status, data, elapsedMs };
      break;
    } catch (e) {
      if (attempt === 2) check('GET /', false, String(e && e.message ? e.message : e));
    }
  }
  if (health) {
    check('GET / returns ok + tier', health.status === 200 && health.data && health.data.status === 'ok' && typeof health.data.tier === 'string', `tier=${health.data && health.data.tier}, ${health.elapsedMs} ms`);
  }

  // 2. Adapter -> canonical GeoJSON -> POST with local-pc from the allowed origin.
  const ws = sampleWorkspace();
  const geojson = workspaceToLoomGeoJSON(ws);
  const pts = geojson.features.filter((f) => f.geometry.type === 'Point');
  const lines = geojson.features.filter((f) => f.geometry.type === 'LineString');
  check('adapter: canonical stops merge directional pair', pts.length === 3, `${pts.length} canonical stops from 4 raw stops`);
  check('adapter: coordinates are [lon, lat]', pts.every((p) => p.geometry.coordinates[0] > 55 && p.geometry.coordinates[0] < 57), 'Ufa lon in [55,57]');
  check('adapter: segment dedupe', lines.length >= 1, `${lines.length} segment features`);

  let postResult = null;
  try {
    const { res, elapsedMs } = await timedFetch(`${BASE}/api/octilinearize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ALLOWED_ORIGIN },
      body: JSON.stringify({ geojson, tier: 'local-pc' }),
    });
    const acao = res.headers.get('access-control-allow-origin');
    let body = null;
    const text = await res.text();
    try { body = JSON.parse(text); } catch (_) {}
    postResult = { res, acao, body, elapsedMs };
  } catch (e) {
    check(`POST from ${TARGET_ENV} origin`, false, String(e && e.message ? e.message : e));
  }
  if (postResult) {
    const { res, acao, body, elapsedMs } = postResult;
    check(`POST from ${TARGET_ENV} origin returns 200`, res.status === 200, `${res.status}, ${elapsedMs} ms`);
    check(`CORS allows ${TARGET_ENV} Space origin`, acao === ALLOWED_ORIGIN, `ACAO=${acao}`);
    if (body && body.properties) {
      check('requestedTier preserved', body.properties.requestedTier === 'local-pc', `requestedTier=${body.properties.requestedTier}`);
      const expectedTier = health && health.data ? health.data.tier : 'cloud-free';
      check('tier clamped to node tier', body.properties.tier === expectedTier, `tier=${body.properties.tier}, node=${expectedTier}`);
      check('response is GeoJSON FeatureCollection', body.type === 'FeatureCollection' && Array.isArray(body.features), `${body.features ? body.features.length : 0} features`);
      const outPoints = body.features.filter((f) => f.geometry && f.geometry.type === 'Point');
      check('output keeps canonical station ids', outPoints.length === pts.length && outPoints.every((p) => p.properties && p.properties.station_id), `engine=${body.properties.engine || 'echo/stub'}`);
    } else {
      check('POST body is the layout GeoJSON', false, 'no properties in response');
    }
  }

  // 3. CORS from origins outside the allow-list. A browser blocks these because
  // the header is absent. This includes the other environment's Space origin.
  const blockedOrigins = [
    { origin: BLOCKED_ORIGIN, label: TARGET_ENV === 'dev' ? 'prod' : 'dev' },
    { origin: 'https://huggingface.co', label: 'huggingface.co' },
    { origin: 'https://example.com', label: 'example.com' },
  ];
  for (const { origin, label } of blockedOrigins) {
    try {
      const { res } = await timedFetch(`${BASE}/api/octilinearize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({ geojson, tier: 'local-pc' }),
      });
      const acao = res.headers.get('access-control-allow-origin');
      await res.text();
      check(`CORS blocks ${label} origin`, acao === null || acao !== origin, `ACAO=${acao}`);
    } catch (e) {
      check(`CORS blocks ${label} origin`, false, String(e && e.message ? e.message : e));
    }
  }

  console.log(failures === 0 ? '\nAll live checks passed.' : `\n${failures} live check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
