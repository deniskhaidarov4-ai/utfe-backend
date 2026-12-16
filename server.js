'use strict';

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const { NODE_TIER, tierConfig, normalizeRequestedTier, clampTier } = require('./src/tiers');
const { Dispatcher } = require('./src/dispatcher');
const { LRUCache } = require('./src/cache');
const { RateLimiter } = require('./src/rateLimiter');
const { LoomHandler } = require('./src/handlers/loom');

const VERSION = require('./package.json').version;
// Bump this when the wire contract changes in a way that older frontends
// cannot read. The contract is documented in docs/CONTRACT.md.
const CONTRACT_VERSION = 1;

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function hashKey(geojson, tier, options) {
  return crypto.createHash('sha256').update(stableStringify({ geojson, tier, options: options || {} })).digest('hex');
}

// Merge request body options into geojson.properties.options so the Loom
// handler can read them (e.g. layout, gridSize, baseGraph, maxGridDist).
// Handles both flat ({ layout: 'geographic' }) and nested ({ options: {...} }) forms.
function mergeBodyOptionsIntoGeojson(geojson, bodyOptions, { forceGeographic = false } = {}) {
  if (!geojson || typeof geojson !== 'object') return geojson;
  const inner = (bodyOptions && bodyOptions.options && typeof bodyOptions.options === 'object')
    ? bodyOptions.options
    : (bodyOptions || {});
  const merged = { ...((geojson.properties && geojson.properties.options) || {}), ...inner };
  if (forceGeographic && !merged.layout) merged.layout = 'geographic';
  if (!geojson.properties) geojson.properties = {};
  geojson.properties.options = merged;
  return geojson;
}

function isAllowedOrigin(origin, allowedOrigins) {
  if (!origin) return true; // curl / server-to-server
  if (allowedOrigins.includes(origin)) return true;
  try {
    const u = new URL(origin);
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || /^127(?:\.\d{1,3}){3}$/.test(u.hostname)) return true;
  } catch (_) {}
  return false;
}

function createApp(overrides = {}) {
  const nodeTier = overrides.nodeTier || NODE_TIER;
  const cfg = tierConfig(nodeTier);
  const allowedOrigins = (overrides.corsOrigins || process.env.CORS_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const loom = overrides.loomHandler || new LoomHandler({
    binDir: process.env.LOOM_BIN_DIR || '/opt/loom/bin',
    enabled: process.env.LOOM_ENABLED !== 'false',
  });

  // Handler registry. LOOM is the first handler; future NumPy/SciPy and
  // OR-Tools endpoints register here and inherit queue, timeout, tier and cache.
  const handlers = { octilinearize: loom, geographic: loom, ...(overrides.handlers || {}) };
  const dispatcher = new Dispatcher({
    concurrency: cfg.concurrency,
    queueMax: cfg.queueMax,
    timeoutMs: cfg.timeoutMs,
  });
  const cache = new LRUCache({ max: cfg.cacheMax });
  const rateLimiter = new RateLimiter({ limitPerMin: cfg.rateLimitPerMin });

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.setHeader('X-Metro-Node-Tier', nodeTier);
    next();
  });

  app.use(cors({
    origin(origin, cb) {
      const ok = isAllowedOrigin(origin, allowedOrigins);
      // A rejected origin must not get an Access-Control-Allow-Origin header.
      cb(null, ok);
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type'],
    maxAge: 600,
  }));
  app.use(express.json({ limit: '50mb' }));

  // JSON body parse errors come back as structured JSON, not Express HTML.
  app.use((err, req, res, next) => {
    if (err && (err.type === 'entity.too.large' || err.status === 413)) {
      return res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds 50 MB', retryable: false } });
    }
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: { code: 'BAD_JSON', message: 'Request body is not valid JSON', retryable: false } });
    }
    return next(err);
  });

  // Minimal on purpose: the frontend probes this endpoint and checks
  // contractVersion before it sends layout requests.
  app.get('/', (req, res) => {
    res.json({ status: 'ok', tier: nodeTier, contractVersion: CONTRACT_VERSION });
  });

  app.get('/health', (req, res) => {
    res.json({
      status: 'ok',
      tier: nodeTier,
      version: VERSION,
      handlers: Object.fromEntries(Object.entries(handlers).map(([k, h]) => [k, typeof h.info === 'function' ? h.info() : { available: true }])),
      queue: dispatcher.stats(),
      cache: cache.stats(),
    });
  });

  app.get('/api/handlers', (req, res) => {
    res.json({
      tier: nodeTier,
      handlers: Object.fromEntries(Object.entries(handlers).map(([k, h]) => [k, typeof h.info === 'function' ? h.info() : { available: true }])),
    });
  });

  app.post('/api/octilinearize', async (req, res) => {
    const body = req.body || {};
    const { geojson, tier, options } = body;
    if (!geojson) {
      return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'geojson required', retryable: false } });
    }
    const requestedTier = normalizeRequestedTier(tier);
    const effectiveTier = clampTier(requestedTier);
    const effectiveCfg = tierConfig(effectiveTier);

    const rate = rateLimiter.consume(req.ip || 'unknown');
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      return res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many requests', retryable: true, retryAfterSec: rate.retryAfterSec } });
    }

    const cacheKey = hashKey(geojson, effectiveTier, options);
    const cached = cache.get(cacheKey);
    if (cached) {
      res.setHeader('X-Metro-Cache', 'hit');
      res.setHeader('X-Metro-Tier', effectiveTier);
      res.setHeader('X-Metro-Backend', 'loom');
      return res.json({
        ...cached,
        properties: { ...(cached.properties || {}), requestedTier, tier: effectiveTier, cached: true },
      });
    }

    const handler = handlers.octilinearize;
    if (!handler || (typeof handler.available === 'function' && !handler.available())) {
      return res.status(503).json({
        error: { code: 'LOOM_UNAVAILABLE', message: 'Layout handler is not available on this node', retryable: true },
      });
    }

    // Merge body options (e.g. layout: 'geographic') into geojson.properties.options
    // so the Loom handler can read them.
    const geojsonWithOpts = mergeBodyOptionsIntoGeojson(JSON.parse(JSON.stringify(geojson)), options);

    try {
      const result = await dispatcher.enqueue(handler, geojsonWithOpts, {
        tier: effectiveTier,
        timeoutMs: effectiveCfg.timeoutMs,
      });
      if (!result || result.type !== 'FeatureCollection') {
        return res.status(503).json({ error: { code: 'HANDLER_BAD_OUTPUT', message: 'Handler returned no FeatureCollection', retryable: true } });
      }
      const out = {
        ...result,
        properties: {
          ...(geojson.properties || {}),
          ...(result.properties || {}),
          requestedTier,
          tier: effectiveTier,
          cached: false,
        },
      };
      // Cache only successful results, without per-request tier request fields.
      const toCache = { ...out, properties: { ...out.properties } };
      delete toCache.properties.requestedTier;
      delete toCache.properties.tier;
      delete toCache.properties.cached;
      cache.set(cacheKey, toCache);
      res.setHeader('X-Metro-Cache', 'miss');
      res.setHeader('X-Metro-Tier', effectiveTier);
      res.setHeader('X-Metro-Backend', 'loom');
      return res.json(out);
    } catch (err) {
      const status = err && err.status ? err.status : 503;
      if (status === 504) res.setHeader('Retry-After', '2');
      if (status === 503 && err && err.code === 'QUEUE_FULL') res.setHeader('Retry-After', '5');
      return res.status(status).json({
        error: {
          code: (err && err.code) || 'HANDLER_FAILED',
          message: (err && err.message) || 'Layout failed',
          retryable: err && err.retryable !== undefined ? err.retryable : true,
          ...(err && err.stage ? { stage: err.stage } : {}),
        },
      });
    }
  });

  app.post('/api/geographic', async (req, res) => {
    const body = req.body || {};
    const { geojson, tier, options } = body;
    if (!geojson) {
      return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'geojson required', retryable: false } });
    }
    const requestedTier = normalizeRequestedTier(tier);
    const effectiveTier = clampTier(requestedTier);
    const effectiveCfg = tierConfig(effectiveTier);

    const rate = rateLimiter.consume(req.ip || 'unknown');
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      return res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many requests', retryable: true, retryAfterSec: rate.retryAfterSec } });
    }

    const cacheKey = hashKey(geojson, effectiveTier, options);
    const cached = cache.get(cacheKey);
    if (cached) {
      res.setHeader('X-Metro-Cache', 'hit');
      res.setHeader('X-Metro-Tier', effectiveTier);
      res.setHeader('X-Metro-Backend', 'loom');
      return res.json({
        ...cached,
        properties: { ...(cached.properties || {}), requestedTier, tier: effectiveTier, cached: true },
      });
    }

    const handler = handlers.geographic;
    if (!handler || (typeof handler.available === 'function' && !handler.available())) {
      return res.status(503).json({
        error: { code: 'LOOM_UNAVAILABLE', message: 'Layout handler is not available on this node', retryable: true },
      });
    }

    // /api/geographic always uses geographic layout unless explicitly overridden.
    const geojsonWithOpts = mergeBodyOptionsIntoGeojson(JSON.parse(JSON.stringify(geojson)), options, { forceGeographic: true });

    try {
      const result = await dispatcher.enqueue(handler, geojsonWithOpts, {
        tier: effectiveTier,
        timeoutMs: effectiveCfg.timeoutMs,
      });
      if (!result || result.type !== 'FeatureCollection') {
        return res.status(503).json({ error: { code: 'HANDLER_BAD_OUTPUT', message: 'Handler returned no FeatureCollection', retryable: true } });
      }
      const out = {
        ...result,
        properties: {
          ...(geojson.properties || {}),
          ...(result.properties || {}),
          requestedTier,
          tier: effectiveTier,
          cached: false,
        },
      };
      // Cache only successful results, without per-request tier request fields.
      const toCache = { ...out, properties: { ...out.properties } };
      delete toCache.properties.requestedTier;
      delete toCache.properties.tier;
      delete toCache.properties.cached;
      cache.set(cacheKey, toCache);
      res.setHeader('X-Metro-Cache', 'miss');
      res.setHeader('X-Metro-Tier', effectiveTier);
      res.setHeader('X-Metro-Backend', 'loom');
      return res.json(out);
    } catch (err) {
      const status = err && err.status ? err.status : 503;
      if (status === 504) res.setHeader('Retry-After', '2');
      if (status === 503 && err && err.code === 'QUEUE_FULL') res.setHeader('Retry-After', '5');
      return res.status(status).json({
        error: {
          code: (err && err.code) || 'HANDLER_FAILED',
          message: (err && err.message) || 'Layout failed',
          retryable: err && err.retryable !== undefined ? err.retryable : true,
          ...(err && err.stage ? { stage: err.stage } : {}),
        },
      });
    }
  });

  // Generic dispatcher entry for future handlers (NumPy/SciPy ridership, OR-Tools).
  // The handler name must exist in the registry.
  app.post('/api/dispatch/:name', async (req, res) => {
    const name = req.params.name;
    const handler = handlers[name];
    if (!handler || name === 'octilinearize') {
      return res.status(404).json({ error: { code: 'UNKNOWN_HANDLER', message: `No handler named ${name}`, retryable: false } });
    }
    const requestedTier = normalizeRequestedTier(req.body && req.body.tier);
    const effectiveTier = clampTier(requestedTier);
    const rate = rateLimiter.consume(req.ip || 'unknown');
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      return res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many requests', retryable: true, retryAfterSec: rate.retryAfterSec } });
    }
    try {
      const result = await dispatcher.enqueue(handler, req.body || {}, { tier: effectiveTier, timeoutMs: tierConfig(effectiveTier).timeoutMs });
      return res.json({ ...(result && typeof result === 'object' ? result : { result }), requestedTier, tier: effectiveTier });
    } catch (err) {
      const status = err && err.status ? err.status : 503;
      return res.status(status).json({ error: { code: (err && err.code) || 'HANDLER_FAILED', message: (err && err.message) || 'Handler failed', retryable: true } });
    }
  });

  app.use((req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found', retryable: false } });
  });

  app.locals.dispatcher = dispatcher;
  app.locals.cache = cache;
  app.locals.loom = loom;
  return app;
}

if (require.main === module) {
  const app = createApp();
  const port = Number(process.env.PORT) || 7860;
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`listening on 0.0.0.0:${port} (tier=${NODE_TIER}, loom=${app.locals.loom.available() ? 'ready' : 'missing'})`);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

module.exports = { createApp, hashKey, stableStringify, isAllowedOrigin, CONTRACT_VERSION };
