// demandmodel.js — pure demand core for the v2 demand model.
//
// This module deliberately has no dependency on state, routes, grids or the
// DOM. It takes demand zones and options, and returns productions and
// per-origin tours. Assignment is a separate step and is not implemented here.
//
// Design: DEMAND_MODEL.md §2 and §4.
//
// Units:
//   rate        one-way transit linked trips per resident per day
//   H_i         home-based tours produced by zone i (one tour = two one-way legs)
//   H_ij        tours from i to j
//   T_ij        one-way trips between the pair, T_ij = H_ij + H_ji
//
// Therefore:
//   H_i = population_i × rate / 2
//   Σ_i Σ_j T_ij = population × rate

import { getDistance } from './geo.js';

export const DEMAND_MODEL_VERSION = 1;

export const DEFAULT_TRIP_RATE_BAND = Object.freeze({
    low: 1.5,
    central: 2.0,
    high: 2.5
});

const DEFAULT_ELASTICITY = 1.3;
const DEFAULT_SPEED_KMH = 18.0;
const DEFAULT_WAIT_MIN = 1.5;
const MIN_IMPEDANCE_MIN = 0.1;

// ── Deterrence ──────────────────────────────────────────────────────────────────────────
//
// How much a destination is worth at a given travel time. Two forms, both written as a gamma
// function f(c) = c^α · exp(−β·c):
//
//   power   α = −elasticity, β = 0   → f = c^−β, monotonically falling. THE CURRENT DEFAULT and
//                                      unchanged in every digit.
//   peaked  α = peakMin · decay      → f = c^α · exp(−decay·c), which PEAKS at peakMin minutes.
//
// The power form says the nearest destination is always the most attractive, which is true of a
// walk and false of a bus: observed trip-length distributions for non-walking trips are hump-shaped.
// The model already acts on that belief elsewhere - tripLengthMultiplier discards sub-kilometre trips
// as walk/other - but it applies that filter AFTER the allocation, so short destinations skew the
// arithmetic and are then thrown away. The peaked form is the same belief applied one step earlier.
//
// From 2.4.3.1 (owner, 2026-02-20) the PEAKED form is the default, because its figures were judged
// more realistic; `power` stays selectable and bit-identical, so a comparison is one switch away.
// Its two numbers must be anchored to an external source (the city's typical bus trip length), never
// tuned until the map looks right: the 15-minute default is a documented placeholder, not a calibration.
export const SUPPORTED_DETERRENCE_FORMS = Object.freeze(['power', 'peaked']);
export const DEFAULT_DETERRENCE = Object.freeze({
    form: 'peaked',
    // Only read by the peaked form: the travel time the model likes best, in minutes.
    // 15, not 20, is the owner's 2026-02-20 default; a measured trip length still overrides it.
    peakMin: 15,
    // Only read by the peaked form: how fast the weight falls beyond the peak, per minute.
    decay: 0.05
});

/**
 * Normalise a PERSISTED deterrence block (workspace v15). Unlike resolveDeterrence this keeps
 * "no number chosen" as null instead of filling in the placeholder, so a saved workspace can keep
 * following the measured trip length (or the 15-minute default) rather than freezing today's value.
 * Returns null for anything that is not a usable shape, so a junk key is dropped instead of guessed.
 */
export function normalizeDeterrence(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (raw.form === 'power') return { form: 'power' };
    if (raw.form !== 'peaked') return null;
    return {
        form: 'peaked',
        peakMin: finitePositiveOrNull(raw.peakMin),
        decay: finitePositiveOrNull(raw.decay)
    };
}

/** Turn a persisted block into the request setDeterrence() accepts (null = leave unset). */
export function deterrenceRequest(stored) {
    const clean = normalizeDeterrence(stored);
    if (!clean) return null;
    if (clean.form !== 'peaked') return { form: 'power' };
    return {
        form: 'peaked',
        peakMin: clean.peakMin ?? undefined,
        decay: clean.decay ?? undefined
    };
}

function finitePositiveOrNull(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
}

/** Normalise a deterrence request into the two numbers the weight function reads. */
export function resolveDeterrence(input, elasticityFallback = DEFAULT_ELASTICITY) {
    const source = input && typeof input === 'object' ? input : {};
    const form = SUPPORTED_DETERRENCE_FORMS.includes(source.form) ? source.form : DEFAULT_DETERRENCE.form;
    const elasticity = finitePositive(elasticityFallback, DEFAULT_ELASTICITY);
    if (form !== 'peaked') return { form: 'power', elasticity };
    const peakMin = finitePositive(source.peakMin, DEFAULT_DETERRENCE.peakMin);
    const decay = finitePositive(source.decay, DEFAULT_DETERRENCE.decay);
    // α = peak · decay is what puts the peak at peakMin. Kept explicit rather than derived at every
    // call so the number the weight uses is the number the documentation states.
    return { form: 'peaked', elasticity, peakMin, decay, alpha: peakMin * decay };
}

/**
 * The deterrence weight for one travel time. Pure; the harness pins both forms against it.
 * Returns 0 for a non-positive or non-finite time, so a missing centroid drops out instead of
 * producing NaN into a sum.
 */
export function deterrenceWeight(minutes, config) {
    const c = Number(minutes);
    if (!Number.isFinite(c) || c <= 0) return 0;
    if (config?.form === 'peaked') {
        const alpha = Number(config.alpha);
        const decay = Number(config.decay);
        if (!Number.isFinite(alpha) || !Number.isFinite(decay)) return 0;
        const w = Math.pow(c, alpha) * Math.exp(-decay * c);
        return Number.isFinite(w) && w > 0 ? w : 0;
    }
    const elasticity = finitePositive(config?.elasticity, DEFAULT_ELASTICITY);
    const w = Math.pow(c, -elasticity);
    return Number.isFinite(w) && w > 0 ? w : 0;
}

function finitePositive(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

function zonePopulation(zone) {
    const n = Number(zone?.population);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

function zoneAttraction(zone) {
    const n = Number(zone?.attractionMass);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

function zoneId(zone, index) {
    return zone?.id != null ? zone.id : `zone_${index}`;
}

/**
 * Option B: all-purpose person-trips × transit mode share.
 * `transitShare` is a fraction (0–1), not a percentage.
 * Returns null for invalid or incomplete inputs rather than inventing a rate.
 */
export function effectiveTripRate({ allPurposeTrips, transitShare } = {}) {
    const trips = Number(allPurposeTrips);
    const share = Number(transitShare);
    if (!Number.isFinite(trips) || trips <= 0) return null;
    if (!Number.isFinite(share) || share <= 0 || share > 1) return null;
    return trips * share;
}

/** Resolve a number or a {low, central, high} band to one one-way rate. */
export function resolveTripRate(rateInput) {
    if (typeof rateInput === 'number') return finitePositive(rateInput, null);
    if (rateInput && typeof rateInput === 'object') {
        return finitePositive(rateInput.central, null);
    }
    return null;
}

/** One-way trip rate → tour production rate. */
export function tourRateFromTripRate(rate) {
    const r = finitePositive(rate, null);
    return r == null ? null : r / 2;
}

/**
 * Production per zone, in tours.
 * Returns [{ zoneId, population, tours }].
 */
export function buildTourProductions(zones, rateInput) {
    const rate = resolveTripRate(rateInput);
    if (rate == null) throw new Error('A positive one-way trip rate is required.');
    const tourRate = rate / 2;
    return (zones || []).map((zone, index) => {
        const population = zonePopulation(zone);
        return {
            zoneId: zoneId(zone, index),
            population,
            tours: population * tourRate
        };
    });
}

function defaultImpedance(origin, destination, options) {
    const speed = finitePositive(options.speedKmH, DEFAULT_SPEED_KMH);
    const wait = Number.isFinite(Number(options.waitTimeMin)) ? Number(options.waitTimeMin) : DEFAULT_WAIT_MIN;
    const a = origin?.centroid;
    const b = destination?.centroid;
    if (!a || !b) return null;
    const km = getDistance(a.lat, a.lon, b.lat, b.lon);
    if (!Number.isFinite(km)) return null;
    return (km / speed) * 60 + wait;
}

function effectiveImpedance(origin, destination, options) {
    const raw = typeof options.impedance === 'function'
        ? options.impedance(origin, destination)
        : defaultImpedance(origin, destination, options);
    const minutes = Number(raw);
    if (!Number.isFinite(minutes)) return null;
    return Math.max(MIN_IMPEDANCE_MIN, minutes);
}

/**
 * Build tours for one origin.
 *
 * `eligible(origin, destination)` is a mode/access filter. Destinations it
 * rejects are not renormalised into the remaining set: their tours stay in
 * `excludedTours` and belong to walk/other. Destinations with zero attraction
 * are pruned for compute and do not appear.
 *
 * Returns:
 *   { zoneId, productionTours, allocatedTours, excludedTours, destinations }
 */
export function buildOriginTours(origin, zones, options = {}) {
    const rate = resolveTripRate(options.rate ?? options.tripRate);
    if (rate == null) throw new Error('A positive one-way trip rate is required.');

    const elasticity = finitePositive(options.elasticity ?? options.timeElasticity, DEFAULT_ELASTICITY);
    const deterrence = resolveDeterrence(options.deterrence, elasticity);
    const eligible = typeof options.eligible === 'function' ? options.eligible : null;
    const originId = zoneId(origin, 0);
    const productionTours = zonePopulation(origin) * (rate / 2);

    if (productionTours <= 0) {
        return {
            zoneId: originId,
            productionTours: 0,
            allocatedTours: 0,
            excludedTours: 0,
            destinations: [],
            allDestinations: []
        };
    }

    const weighted = [];
    let totalWeight = 0;

    for (let j = 0; j < zones.length; j++) {
        const destination = zones[j];
        const destinationId = zoneId(destination, j);
        if (destination === origin || destinationId === originId) continue;

        // Weight every destination first. Eligibility is applied after the
        // allocation, so rejecting a destination moves its share to
        // walk/other instead of renormalising it into the eligible set.
        const attraction = zoneAttraction(destination);
        if (attraction <= 0) continue;
        const minutes = effectiveImpedance(origin, destination, options);
        if (minutes == null) continue;
        const weight = attraction * deterrenceWeight(minutes, deterrence);
        if (!(weight > 0) || !Number.isFinite(weight)) continue;
        weighted.push({
            zoneId: destinationId,
            destination,
            attraction,
            impedanceMin: minutes,
            weight,
            eligible: eligible ? !!eligible(origin, destination) : true
        });
        totalWeight += weight;
    }

    if (totalWeight <= 0) {
        return {
            zoneId: originId,
            productionTours,
            allocatedTours: 0,
            excludedTours: productionTours,
            destinations: [],
            allDestinations: []
        };
    }

    const scale = productionTours / totalWeight;
    let allocatedTours = 0;
    let excludedTours = 0;
    const destinations = [];

    for (const item of weighted) {
        item.tours = item.weight * scale;
        if (item.eligible) {
            allocatedTours += item.tours;
            destinations.push(item);
        } else {
            excludedTours += item.tours;
        }
    }

    return {
        zoneId: originId,
        productionTours,
        allocatedTours,
        excludedTours,
        destinations,
        // Every destination that received a share before the access/mode
        // filter. The demand heatmap uses this for latent attraction; the
        // assignment still uses `destinations` only.
        allDestinations: weighted
    };
}

/**
 * Stream one origin at a time; no full OD matrix is stored.
 * `onOrigin(result, originIndex)` is optional.
 *
 * `eligible` rejects destinations without renormalising their tours away:
 * rejected tours are reported in `excludedTours` and represent walk/other.
 */
export function streamOriginTours(zones, options, onOrigin) {
    const list = zones || [];
    const results = {
        originCount: list.length,
        totalProductionTours: 0,
        totalAllocatedTours: 0,
        totalExcludedTours: 0,
        excludedOrigins: 0
    };

    for (let i = 0; i < list.length; i++) {
        const r = buildOriginTours(list[i], list, options);
        results.totalProductionTours += r.productionTours;
        results.totalAllocatedTours += r.allocatedTours;
        results.totalExcludedTours += r.excludedTours;
        if (r.excludedTours > 0) results.excludedOrigins++;
        if (typeof onOrigin === 'function') onOrigin(r, i);
    }

    results.oneWayTrips = results.totalAllocatedTours * 2;
    results.excludedOneWayTrips = results.totalExcludedTours * 2;
    return results;
}

/**
 * Small-scale matrix helper for tests and diagnostics. Do not use this for
 * the full city: use streamOriginTours there.
 *
 * Returns:
 *   { matrix, tours, summary, zones }
 * where matrix[i][j] is H_ij in tours.
 */
export function buildTourMatrix(zones, options = {}) {
    const list = zones || [];
    const n = list.length;
    const matrix = Array.from({ length: n }, () => new Float64Array(n));
    const indexById = new Map();
    for (let i = 0; i < n; i++) indexById.set(zoneId(list[i], i), i);

    const summary = streamOriginTours(list, options, (originResult, i) => {
        for (const d of originResult.destinations) {
            const j = indexById.get(d.zoneId);
            if (j != null) matrix[i][j] = d.tours;
        }
    });

    return { matrix, summary, zones: list };
}

/**
 * Convert tours H_ij to one-way pair flows T_ij = H_ij + H_ji.
 * Returns a symmetric matrix; the diagonal stays zero.
 */
export function tourMatrixToOneWay(tourMatrix) {
    const n = tourMatrix.length;
    const out = Array.from({ length: n }, () => new Float64Array(n));
    for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
            if (i === j) continue;
            out[i][j] = (tourMatrix[i]?.[j] || 0) + (tourMatrix[j]?.[i] || 0);
        }
    }
    return out;
}

export function sumMatrix(matrix) {
    let total = 0;
    for (const row of matrix || []) {
        for (const value of row) total += Number(value) || 0;
    }
    return total;
}

export function sumProductions(productions) {
    return (productions || []).reduce((sum, p) => sum + (Number(p.tours) || 0), 0);
}
