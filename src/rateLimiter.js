'use strict';

// Fixed-window per-key limiter. Small and dependency-free; good enough for the
// public gateway. A key is normally the client IP.
class RateLimiter {
  constructor({ limitPerMin }) {
    this.limit = limitPerMin;
    this.windowMs = 60 * 1000;
    this.buckets = new Map();
  }

  consume(key, now = Date.now()) {
    const windowStart = Math.floor(now / this.windowMs) * this.windowMs;
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.start !== windowStart) {
      bucket = { start: windowStart, count: 0 };
      this.buckets.set(key, bucket);
      if (this.buckets.size > 5000) {
        for (const [k, v] of this.buckets) {
          if (v.start !== windowStart) this.buckets.delete(k);
        }
      }
    }
    if (bucket.count >= this.limit) {
      const retryAfterSec = Math.max(1, Math.ceil((windowStart + this.windowMs - now) / 1000));
      return { allowed: false, retryAfterSec };
    }
    bucket.count += 1;
    return { allowed: true, remaining: this.limit - bucket.count, retryAfterSec: 0 };
  }
}

module.exports = { RateLimiter };
