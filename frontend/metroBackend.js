// metroBackend.js — failover router for the Metro backend.
//
// Candidate order is fixed: local-a, local-b, cloud, client-snap.
// Local probes run in parallel with a short timeout; the cloud probe runs in
// parallel with a long timeout so a sleeping Render free instance can wake.
// Backend state is modelled as healthy / cold / down, not binary.
// Responses are cached in memory by canonical stop/segment hash + tier + options,
// never by raw JSON bytes.

import {
  workspaceToLoomGeoJSON,
  reattachLoomOutput,
  canonicalHash,
  stableStringify,
} from './metroAdapter.js';
import { snapOctilinear } from './octilinearSnap.js';
import { getBackends, getLayoutOptions, PROBE_TIMEOUTS_MS, POST_TIMEOUTS_MS } from './metroConfig.js';

export class MemoryLRU {
  constructor(max = 32) {
    this.max = max;
    this.map = new Map();
    this.hits = 0;
    this.misses = 0;
  }
  get(key) {
    if (!this.map.has(key)) { this.misses += 1; return undefined; }
    const value = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, value);
    this.hits += 1;
    return value;
  }
  set(key, value) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
  }
  clear() { this.map.clear(); }
  stats() { return { size: this.map.size, max: this.max, hits: this.hits, misses: this.misses }; }
}

export function candidateRank(state) {
  // Used by tests and status UI. Candidate order still decides preference.
  if (state === 'healthy') return 4;
  if (state === 'cold') return 3;
  if (state === 'down') return 1;
  return 0;
}

async function timedFetch(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    return res;
  } finally {
    clearTimeout(timer);
  }
}

export function createMetroRouter(options = {}) {
  let backends = options.backends || getBackends();
  const fetchImpl = options.fetchImpl || ((...args) => fetch(...args));
  const probeTimeouts = { ...PROBE_TIMEOUTS_MS, ...(options.probeTimeouts || {}) };
  const postTimeouts = { ...POST_TIMEOUTS_MS, ...(options.postTimeouts || {}) };
  const cache = options.cache || new MemoryLRU(options.cacheMax || 32);
  const clientSnap = options.clientSnap || snapOctilinear;
  const now = options.now || (() => Date.now());
  const status = { backends: {}, lastBackend: null, lastTier: null, lastError: null };

  function emit(onStatus, patch) {
    Object.assign(status, patch);
    if (typeof onStatus === 'function') {
      try { onStatus({ ...status, backends: { ...status.backends } }); } catch (_) {}
    }
  }

  async function probe(backend) {
    const timeoutMs = backend.kind === 'local' ? probeTimeouts.local : probeTimeouts.cloud;
    const started = now();
    try {
      const res = await timedFetch(fetchImpl, `${backend.url}/`, { method: 'GET', headers: { Accept: 'application/json' } }, timeoutMs);
      if (!res.ok) {
        const state = res.status >= 500 ? 'down' : 'cold';
        return { state, tier: null, httpStatus: res.status, elapsedMs: now() - started };
      }
      let data = null;
      try { data = await res.json(); } catch (_) {}
      const tier = data && (data.tier === 'local-pc' || data.tier === 'cloud-free') ? data.tier : null;
      const elapsedMs = now() - started;
      // A slow answer means the node woke up (Node "cold" but usable).
      const coldThreshold = backend.kind === 'local' ? 1500 : 5000;
      const state = elapsedMs > coldThreshold ? 'cold' : 'healthy';
      return { state, tier, elapsedMs };
    } catch (e) {
      const aborted = e && (e.name === 'AbortError' || e.code === 'ABORT_ERR');
      // A sleeping local desktop or a sleeping Render free service both look
      // like a timeout. Keep them as "cold" so they are tried before fallback.
      return { state: 'cold', tier: null, error: aborted ? 'timeout' : String(e && e.message ? e.message : e), elapsedMs: now() - started };
    }
  }

  async function post(backend, probeResult, input, payloadOptions, timeoutMs) {
    const advertisedTier = probeResult.tier || (backend.kind === 'local' ? 'local-pc' : 'cloud-free');
    const requestedTier = payloadOptions && payloadOptions.requestTier === 'local-pc' ? 'local-pc' : advertisedTier;
    const bodyOptions = { ...((payloadOptions && payloadOptions.options) || {}) };
    const res = await timedFetch(fetchImpl, `${backend.url}/api/octilinearize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ geojson: input, tier: requestedTier, options: bodyOptions }),
    }, timeoutMs);
    let data = null;
    try { data = await res.json(); } catch (_) {}
    if (!res.ok) {
      const code = data && data.error && data.error.code ? data.error.code : `HTTP_${res.status}`;
      const err = new Error(code);
      err.code = code;
      err.status = res.status;
      throw err;
    }
    if (!data || data.type !== 'FeatureCollection' || !Array.isArray(data.features)) {
      const err = new Error('BAD_BACKEND_OUTPUT');
      err.code = 'BAD_BACKEND_OUTPUT';
      throw err;
    }
    const geojson = reattachLoomOutput(input, data);
    const effectiveTier = (data.properties && data.properties.tier) || advertisedTier;
    geojson.properties = {
      ...(geojson.properties || {}),
      ...(data.properties || {}),
      source: backend.id,
      tier: effectiveTier,
      requestedTier,
      cached: !!(data.properties && data.properties.cached),
    };
    return { geojson, tier: effectiveTier, requestedTier };
  }

  async function route(input, payloadOptions = {}, onStatus = null) {
    const cacheExtra = `${payloadOptions.requestTier || ''}|${stableStringify(payloadOptions.options || {})}`;
    const cacheKey = canonicalHash(input, cacheExtra);
    emit(onStatus, { lastError: null });

    const localBackends = backends.filter((b) => b.kind === 'local');
    const cloudBackends = backends.filter((b) => b.kind !== 'local');

    // Start all probes at once. Local results are awaited first so a healthy
    // local answers immediately; the cloud probe keeps warming in the background.
    const probePromises = new Map(backends.map((b) => [b.id, probe(b).then((r) => {
      status.backends[b.id] = { state: r.state, tier: r.tier, elapsedMs: r.elapsedMs };
      emit(onStatus, {});
      return r;
    })]));

    const errors = [];
    const tryBackend = async (backend, probePromise) => {
      const probeResult = await probePromise;
      if (probeResult.state === 'down') {
        errors.push({ backend: backend.id, code: 'BACKEND_DOWN', httpStatus: probeResult.httpStatus });
        return null;
      }
      const timeoutMs = backend.kind === 'local'
        ? (probeResult.state === 'cold' ? postTimeouts.localCold : postTimeouts.localHealthy)
        : (probeResult.state === 'cold' ? postTimeouts.cloudCold : postTimeouts.cloudHealthy);
      emit(onStatus, { activeBackend: backend.id, activeState: probeResult.state });
      try {
        const out = await post(backend, probeResult, input, payloadOptions, timeoutMs);
        const result = {
          geojson: out.geojson,
          backend: backend.id,
          backendState: probeResult.state,
          advertisedTier: probeResult.tier,
          tier: out.tier,
          requestedTier: out.requestedTier,
          cached: false,
          fallback: false,
          errors,
        };
        cache.set(cacheKey, {
          geojson: out.geojson,
          backend: backend.id,
          tier: out.tier,
        });
        return result;
      } catch (e) {
        errors.push({ backend: backend.id, code: (e && e.code) || 'POST_FAILED', message: e && e.message ? e.message : String(e) });
        status.backends[backend.id] = { ...(status.backends[backend.id] || {}), state: e && e.code === 'TIMEOUT' ? 'cold' : 'down' };
        emit(onStatus, {});
        return null;
      }
    };

    // Local candidates in order (local-a, local-b).
    const localPromises = localBackends.map((b) => tryBackend(b, probePromises.get(b.id)));
    // Await in order, but do not launch cloud until both local attempts finish.
    for (let i = 0; i < localPromises.length; i++) {
      const result = await localPromises[i];
      if (result) {
        emit(onStatus, { lastBackend: result.backend, lastTier: result.tier });
        return result;
      }
    }

    // Cloud candidate(s), then client snap.
    for (const backend of cloudBackends) {
      const result = await tryBackend(backend, probePromises.get(backend.id));
      if (result) {
        emit(onStatus, { lastBackend: result.backend, lastTier: result.tier });
        return result;
      }
    }

    // Final fallback: client-side octilinear snap.
    emit(onStatus, { activeBackend: 'client-snap', activeState: 'local' });
    const snapped = clientSnap(input);
    const fallbackResult = {
      geojson: {
        ...snapped,
        properties: {
          ...(snapped.properties || {}),
          source: 'client-snap',
          tier: 'client-snap',
          requestedTier: payloadOptions.requestTier || null,
          cached: false,
        },
      },
      backend: 'client-snap',
      backendState: 'local',
      advertisedTier: 'client-snap',
      tier: 'client-snap',
      requestedTier: payloadOptions.requestTier || null,
      cached: false,
      fallback: true,
      errors,
    };
    cache.set(cacheKey, { geojson: fallbackResult.geojson, backend: 'client-snap', tier: 'client-snap' });
    emit(onStatus, { lastBackend: 'client-snap', lastTier: 'client-snap', lastError: errors.length ? errors[errors.length - 1] : null });
    return fallbackResult;
  }

  async function getMetroLayout(workspace, opts = {}) {
    const layoutOptions = { ...getLayoutOptions(), ...(opts.options || {}) };
    const input = opts.geojson || workspaceToLoomGeoJSON(workspace, { ...opts, ...layoutOptions });
    const payloadOptions = { options: layoutOptions, requestTier: opts.requestTier };
    const cacheExtra = `${payloadOptions.requestTier || ''}|${stableStringify(payloadOptions.options)}`;
    const key = canonicalHash(input, cacheExtra);
    if (!opts.force) {
      const hit = cache.get(key);
      if (hit) {
        emit(opts.onStatus, {});
        return {
          geojson: hit.geojson,
          backend: hit.backend,
          tier: hit.tier,
          cached: true,
          fallback: hit.backend === 'client-snap',
          errors: [],
        };
      }
    }
    return route(input, payloadOptions, opts.onStatus);
  }

  function setBackends(next) {
    if (Array.isArray(next)) backends = next;
  }

  return {
    route,
    getMetroLayout,
    probe,
    setBackends,
    getBackends: () => backends,
    cache,
    status,
  };
}

let defaultRouter = null;
export function getMetroRouter() {
  if (!defaultRouter) defaultRouter = createMetroRouter();
  return defaultRouter;
}

export async function routeMetroWorkspace(workspace, opts = {}) {
  return getMetroRouter().getMetroLayout(workspace, opts);
}
