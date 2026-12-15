'use strict';

// Node tier is fixed by the deployment environment. A node can only clamp a
// caller's request downward, never upward.
const RAW_NODE_TIER = process.env.NODE_TIER || 'cloud-free';
const NODE_TIER = RAW_NODE_TIER === 'local-pc' ? 'local-pc' : 'cloud-free';

const TIERS = {
  'cloud-free': {
    concurrency: 1,
    timeoutMs: 45000,
    queueMax: 12,
    rateLimitPerMin: 30,
    cacheMax: 24,
    maxNodes: 1500,
    maxSegments: 4000,
    maxBodyBytes: 50 * 1024 * 1024,
    octiArgs: ['-m', 'heur', '--ilp-solver', 'glpk', '--retry-on-error', '--ilp-time-limit', '5'],
  },
  'local-pc': {
    concurrency: 2,
    timeoutMs: 120000,
    queueMax: 60,
    rateLimitPerMin: 120,
    cacheMax: 64,
    maxNodes: 20000,
    maxSegments: 40000,
    maxBodyBytes: 50 * 1024 * 1024,
    octiArgs: ['-m', 'heur', '--ilp-solver', 'glpk', '--retry-on-error', '--ilp-time-limit', '30'],
  },
};

function envInt(name, fallback) {
  const n = Number.parseInt(process.env[name], 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function tierConfig(tier) {
  const base = TIERS[tier] || TIERS['cloud-free'];
  return {
    ...base,
    concurrency: envInt(tier === NODE_TIER ? 'MAX_CONCURRENCY' : `MAX_CONCURRENCY_${tier.replace('-', '_').toUpperCase()}`, base.concurrency),
    timeoutMs: envInt(tier === NODE_TIER ? 'REQUEST_TIMEOUT_MS' : `REQUEST_TIMEOUT_MS_${tier.replace('-', '_').toUpperCase()}`, base.timeoutMs),
    queueMax: envInt(tier === NODE_TIER ? 'QUEUE_MAX' : `QUEUE_MAX_${tier.replace('-', '_').toUpperCase()}`, base.queueMax),
    rateLimitPerMin: envInt(tier === NODE_TIER ? 'RATE_LIMIT_PER_MIN' : `RATE_LIMIT_PER_MIN_${tier.replace('-', '_').toUpperCase()}`, base.rateLimitPerMin),
    cacheMax: envInt(tier === NODE_TIER ? 'CACHE_MAX' : `CACHE_MAX_${tier.replace('-', '_').toUpperCase()}`, base.cacheMax),
  };
}

function normalizeRequestedTier(requested) {
  return requested === 'local-pc' ? 'local-pc' : 'cloud-free';
}

function clampTier(requested) {
  const reqTier = normalizeRequestedTier(requested);
  if (NODE_TIER === 'local-pc') return reqTier;
  // A 512 MB cloud node never runs local-pc precision.
  return 'cloud-free';
}

module.exports = { NODE_TIER, TIERS, tierConfig, normalizeRequestedTier, clampTier };
