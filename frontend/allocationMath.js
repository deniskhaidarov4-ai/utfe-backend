// allocationMath.js — pure partitioning helpers for route allocation.
//
// A trip must be counted once. These helpers are the only places that turn
// route costs or stop-pair weights into shares, so Tier 1 can assert the
// partition without booting the app state.

// The within-route stop-pair costs. With a run span, the rider also waits at the boarding stop,
// so a pair the buses skip has an INFINITE wait and must not win on ride time alone; without a
// span every run serves every stop and the ride time is the whole cost. Kept here, as a pure
// function of the competitor, because the distribution loop runs after the route loop: a flag
// read from that loop's local scope took the whole allocation down with "spanActive is not
// defined" (fixed 2026-02-21).
export function stopPairCosts(pairs, spanActive) {
    const list = Array.isArray(pairs) ? pairs : [];
    return spanActive ? list.map(p => p.T + p.wait) : list.map(p => p.T);
}

export function logitShares(costs, beta) {
    if (!Array.isArray(costs) || costs.length === 0) return [];
    const b = Number(beta);
    if (!Number.isFinite(b)) return costs.map(() => 1 / costs.length);
    const utils = costs.map(c => -b * Number(c));
    const maxU = Math.max(...utils);
    const exps = utils.map(u => Math.exp(u - maxU));
    const sum = exps.reduce((a, e) => a + e, 0);
    if (!(sum > 0) || !Number.isFinite(sum)) return costs.map(() => 1 / costs.length);
    return exps.map(e => e / sum);
}

// Which stop of a place a passenger uses, when the SAME route serves that place more than
// once inside one leg. The lasso/spoon shape is the real case: A-B1-C-D-E-B2-A, where B1
// and B2 are opposite sides of one road and therefore one place. A-B1 is a ten-minute ride;
// A-B2 is the whole loop. Weighting those two by population × attraction alone gave them
// nearly equal ridership — the model priced the route at its FASTEST variant (the place
// pair's minimum time, used by logitShares) and then sent half the passengers on its
// slowest one (owner, 2026-02-19).
//
// The disutility is the EXCESS over the fastest variant of that same place pair, not the
// absolute time: the absolute time is already priced against competing routes by the
// place-pair logit, so charging it a second time here would count the minimum twice. That
// gives the property which makes this safe to ship: when every variant of a place pair
// takes the same time — true everywhere except a route that revisits a place inside one
// leg — every factor is exactly 1 and NOT ONE NUMBER MOVES.
//
// `minutesValue` is the same value of time the route-choice logit uses, so one minute costs
// the same in both decisions. Underflow cannot break the partition: the fastest variant's
// factor is exactly 1, and if every weight is zero the flow collapses onto that fastest
// variant rather than being spread evenly over an arbitrary set.
export function timePenalisedShares(weights, times, minutesValue) {
    const list = Array.isArray(weights) ? weights : [];
    const n = Math.min(list.length, Array.isArray(times) ? times.length : 0);
    if (n === 0) return [];
    if (n === 1) return [1];

    const beta = Number(minutesValue);
    let minT = Infinity;
    let fastest = 0;
    for (let i = 0; i < n; i++) {
        const t = Number(times[i]);
        if (Number.isFinite(t) && t < minT) { minT = t; fastest = i; }
    }
    if (!Number.isFinite(beta) || beta <= 0 || !Number.isFinite(minT)) {
        return proportionalShares(list.slice(0, n));
    }

    const penalised = new Array(n);
    for (let i = 0; i < n; i++) {
        const t = Number(times[i]);
        const excess = Number.isFinite(t) ? Math.max(0, t - minT) : 0;
        penalised[i] = (Number(list[i]) || 0) * Math.exp(-beta * excess);
    }
    const total = penalised.reduce((a, w) => a + w, 0);
    if (!(total > 0) || !Number.isFinite(total)) {
        const out = new Array(n).fill(0);
        out[fastest] = 1;
        return out;
    }
    return penalised.map(w => w / total);
}

export function proportionalShares(weights) {
    if (!Array.isArray(weights) || weights.length === 0) return [];
    const total = weights.reduce((a, w) => a + (Number(w) || 0), 0);
    if (!(total > 0) || !Number.isFinite(total)) return weights.map(() => 1 / weights.length);
    return weights.map(w => (Number(w) || 0) / total);
}
