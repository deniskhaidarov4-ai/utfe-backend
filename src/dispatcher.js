'use strict';

// Generic job dispatcher: FIFO queue, bounded concurrency, per-job timeout,
// abort signal for the active handler, and stats. Handlers are pluggable so
// future NumPy/SciPy or OR-Tools endpoints share the same gateway behavior.
class Dispatcher {
  constructor({ concurrency = 1, queueMax = 16, timeoutMs = 30000, queueTimeoutMs = 15000 } = {}) {
    this.concurrency = Math.max(1, concurrency);
    this.queueMax = Math.max(0, queueMax);
    this.timeoutMs = timeoutMs;
    this.queueTimeoutMs = queueTimeoutMs;
    this.active = 0;
    this.queue = [];
    this.statsTotal = { accepted: 0, completed: 0, failed: 0, timedOut: 0, rejected: 0 };
  }

  enqueue(handler, input, { tier, timeoutMs } = {}) {
    if (this.queue.length >= this.queueMax) {
      const err = new Error('Backend queue is full');
      err.code = 'QUEUE_FULL';
      err.status = 503;
      err.retryable = true;
      this.statsTotal.rejected += 1;
      return Promise.reject(err);
    }
    this.statsTotal.accepted += 1;
    return new Promise((resolve, reject) => {
      const job = {
        handler,
        input,
        tier,
        timeoutMs: timeoutMs || this.timeoutMs,
        resolve,
        reject,
        settled: false,
        queuedAt: Date.now(),
      };
      // Waiting jobs cannot sit forever behind a busy worker.
      job.queueTimer = setTimeout(() => {
        if (job.settled) return;
        const idx = this.queue.indexOf(job);
        if (idx >= 0) this.queue.splice(idx, 1);
        const err = new Error('Queue wait timed out');
        err.code = 'QUEUE_TIMEOUT';
        err.status = 503;
        err.retryable = true;
        this.finish(job, err);
      }, this.queueTimeoutMs);
      this.queue.push(job);
      this.pump();
    });
  }

  pump() {
    while (this.active < this.concurrency && this.queue.length > 0) {
      const job = this.queue.shift();
      clearTimeout(job.queueTimer);
      if (job.settled) continue;
      this.active += 1;
      this.runJob(job);
    }
  }

  async runJob(job) {
    const controller = new AbortController();
    let timedOut = false;
    let timeoutReject = null;
    const timeoutPromise = new Promise((_, reject) => { timeoutReject = reject; });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      // Reject even if a handler ignores the abort signal.
      const err = new Error('Layout job timed out');
      err.code = 'TIMEOUT';
      err.status = 504;
      err.retryable = true;
      try { timeoutReject(err); } catch (_) {}
    }, job.timeoutMs);
    const ctx = {
      tier: job.tier,
      signal: controller.signal,
      timeoutMs: job.timeoutMs,
      setChild: (child) => {
        if (controller.signal.aborted && child) {
          try { child.kill('SIGKILL'); } catch (_) {}
        }
        if (ctx._child) {
          try { ctx._child.kill('SIGKILL'); } catch (_) {}
        }
        ctx._child = child;
      },
    };
    try {
      const result = await Promise.race([job.handler.run(job.input, ctx), timeoutPromise]);
      clearTimeout(timer);
      if (job.settled) return;
      this.statsTotal.completed += 1;
      this.finish(job, null, result);
    } catch (cause) {
      // Mark timeoutPromise as handled so a late rejection cannot surface.
      timeoutPromise.catch(() => {});
      clearTimeout(timer);
      if (job.settled) return;
      this.statsTotal.failed += 1;
      let err;
      if (timedOut || controller.signal.aborted) {
        this.statsTotal.timedOut += 1;
        err = new Error('Layout job timed out');
        err.code = 'TIMEOUT';
        err.status = 504;
        err.retryable = true;
      } else if (cause && cause.code) {
        err = cause;
      } else {
        err = new Error(cause && cause.message ? cause.message : 'Layout job failed');
        err.code = 'HANDLER_FAILED';
        err.status = 503;
        err.retryable = true;
      }
      this.finish(job, err);
    } finally {
      try { ctx._child?.kill('SIGKILL'); } catch (_) {}
      this.active -= 1;
      this.pump();
    }
  }

  finish(job, err, result) {
    if (job.settled) return;
    job.settled = true;
    clearTimeout(job.queueTimer);
    if (err) job.reject(err);
    else job.resolve(result);
  }

  stats() {
    return {
      concurrency: this.concurrency,
      active: this.active,
      queued: this.queue.length,
      queueMax: this.queueMax,
      timeoutMs: this.timeoutMs,
      ...this.statsTotal,
    };
  }
}

module.exports = { Dispatcher };
