// demandwiring.js — adapter between the demand core and the existing
// place-based allocation.
//
// The demand core works on derived zones. The existing allocation works on
// place pairs (stop clusters). This module maps each zone to its nearest
// place within a walk-access threshold, streams tours from the demand model,
// and builds a place-pair one-way demand matrix for the existing logit.
//
// Access choice: every place within the walk threshold is a candidate at both
// ends of a tour (up to four each, distance-decay weighted). Destination tours
// are first spread over the destination's candidate places, then allocated to
// the origin's candidates, excluding same-place pairs. The short-trip ramp is
// applied to the access-place pair, not to zone centroids.
//
// No state writes, no schema change. Enabled in memory only.

import { getDistance } from './geo.js';
import { tripLengthMultiplier } from './utils.js';
import { computeDemandZones } from './demandzones.js';
import { streamOriginTours, DEFAULT_DETERRENCE } from './demandmodel.js';
import { placePeriodShareTable, periodSignature, journeyShiftSlots, departureSlotShares } from './demandPeriods.js';
import { anchorPeakMinutes } from './calibration.js';
import { state } from './state.js';

export const DEMAND_WIRING_VERSION = 1;

const DEFAULT_RATE = 2.0;
const DEFAULT_MAX_ACCESS_KM = 1.0;
const MAX_ACCESS_CANDIDATES = 4;
const ACCESS_DECAY_KM = 0.5;
// Travel Time Decay (the β2 slider). Read live rather than mirrored into module state, so the
// slider cannot drift from what the solver uses; the cache signature below carries the value, so
// a change invalidates the cached matrix on the next read. 1.3 is also `DEFAULT_ELASTICITY` in
// demandmodel.js — the demand model used to hardcode that number and ignore the slider entirely,
// which is why dragging β2 never moved a single desire line.
export const DEFAULT_DECAY = 1.3;

// ── Deterrence form (2.4.4, under review) ───────────────────────────────────────────────
//
// Read by the demand core through options.deterrence. From 2.4.3.1 the PEAKED form is the default
// (owner, 2026-02-20: its figures are more realistic, with a 15-minute default peak); `power` stays
// selectable and bit-identical so the released behaviour is one switch away. Still a runtime switch
// and not a workspace field, deliberately - a persisted setting would end up in an exported
// workspace and in the schema, and a shared link must mean the same numbers as the screen.
//
//   window.setDeterrence({ form: 'peaked', peakMin: 15, decay: 0.05 })
//   ?deterrence=power                       (the previous default)
//   ?deterrence=peaked&peak=15&decay=0.05
//
// The cache signature carries the form, so switching it can never serve a matrix computed under the
// other one - the same trap the decay exponent was fixed for.
// Declared BEFORE the first initialDeterrence() call: a const referenced from a function that
// runs during module initialisation sits in the temporal dead zone, the read throws, and the
// catch returned "nothing stored" on every page load (the bug behind the non-persisting peak).
const STORED_DETERRENCE_KEY = 'ufa.deterrence.v1';

let _deterrence = initialDeterrence();

function initialDeterrence() {
    const base = { form: 'peaked' };
    if (typeof window === 'undefined' || !window.location) return base;
    try {
        const params = new URLSearchParams(window.location.search);
        const form = params.get('deterrence');
        if (form === 'power') return { form: 'power' };
        if (form !== 'peaked') {
            // No shareable parameter: fall back to the planner's last choice, remembered in
            // localStorage. It is a UI preference, NOT workspace data - it must never end up in an
            // export or in the schema (AGENTS.md: the switch is a hypothesis, not a setting).
            const stored = storedDeterrence();
            return stored || base;
        }
        const peakMin = Number(params.get('peak'));
        const decay = Number(params.get('decay'));
        // A URL peak equal to the placeholder is not an explicit choice: the writer omits it, so a
        // reload lands on `assumed` rather than reporting a placeholder as "set by hand".
        const typedPeak = Number.isFinite(peakMin) && peakMin > 0 && peakMin !== DEFAULT_DETERRENCE.peakMin;
        return {
            form: 'peaked',
            peakMin: typedPeak ? peakMin : undefined,
            decay: Number.isFinite(decay) && decay > 0 ? decay : undefined
        };
    } catch (e) {
        return base;
    }
}

// The planner's last decay choice, remembered across reloads. localStorage rather than the
// workspace: a shared link still carries the form explicitly, and an exported file stays free of a
// runtime preference. Guarded because Node, file:// and private modes can all refuse storage.
function storedDeterrence() {
    try {
        if (typeof localStorage === 'undefined') return null;
        const raw = localStorage.getItem(STORED_DETERRENCE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || (parsed.form !== 'peaked' && parsed.form !== 'power')) return null;
        if (parsed.form === 'power') return { form: 'power' };
        const peakMin = Number(parsed.peakMin);
        const decay = Number(parsed.decay);
        return {
            form: 'peaked',
            peakMin: Number.isFinite(peakMin) && peakMin > 0 ? peakMin : undefined,
            decay: Number.isFinite(decay) && decay > 0 ? decay : undefined
        };
    } catch (e) {
        return null;
    }
}

function rememberDeterrence(request) {
    try {
        if (typeof localStorage === 'undefined') return;
        const form = request && request.form === 'peaked' ? 'peaked' : 'power';
        const stored = { form };
        if (form === 'peaked') {
            const peakMin = Number(request.peakMin);
            const decay = Number(request.decay);
            if (Number.isFinite(peakMin) && peakMin > 0) stored.peakMin = peakMin;
            if (Number.isFinite(decay) && decay > 0) stored.decay = decay;
        }
        localStorage.setItem(STORED_DETERRENCE_KEY, JSON.stringify(stored));
    } catch (e) { /* storage refused: the URL still carries the choice */ }
}

/**
 * Turn a deterrence request into the configuration the core reads.
 *
 * Where the peak comes from, in order of authority:
 *   1. an explicit `peakMin` in the request - for a measurement run, never for the app;
 *   2. the OBSERVED average bus trip length (modelConstants.observedTripKm), converted to a travel
 *      time with the model's own speed and wait. This is the only anchor that is evidence;
 *   3. the documented placeholder (DEFAULT_DETERRENCE.peakMin), if nothing has been measured.
 * The chosen source is carried on the result so every readout can say which one is in force instead
 * of presenting a placeholder as a calibration.
 */
function anchoredDeterrence(request) {
    const source = request && typeof request === 'object' ? request : {};
    if (source.form !== 'peaked') return { form: 'power', source: 'default' };
    const constants = state?.modelConstants || {};
    const explicit = Number(source.peakMin);
    if (Number.isFinite(explicit) && explicit > 0) {
        const decay = Number(source.decay);
        return {
            form: 'peaked',
            peakMin: explicit,
            decay: Number.isFinite(decay) && decay > 0 ? decay : undefined,
            source: 'explicit'
        };
    }
    const observed = Number(constants.observedTripKm);
    const anchored = Number.isFinite(observed) && observed > 0
        ? anchorPeakMinutes({ observedTripKm: observed, speedKmH: constants.speedKmH, waitTimeMin: constants.waitTimeMin })
        : null;
    if (anchored != null) {
        const decay = Number(source.decay);
        return {
            form: 'peaked',
            peakMin: anchored,
            decay: Number.isFinite(decay) && decay > 0 ? decay : undefined,
            source: 'observed'
        };
    }
    const decay = Number(source.decay);
    // The placeholder is returned as a VALUE, not left implicit: a readout that says "peaked" without
    // saying at which minute is how a placeholder ends up quoted as if it were a calibration.
    return {
        form: 'peaked',
        peakMin: DEFAULT_DETERRENCE.peakMin,
        decay: Number.isFinite(decay) && decay > 0 ? decay : undefined,
        source: 'assumed'
    };
}

export function getDeterrence() {
    // Resolved on read so a change to the observed trip length cannot leave a stale peak behind.
    return { ...anchoredDeterrence(_deterrence) };
}

/** Switch the deterrence form. Invalid input falls back to the current form rather than guessing.
 *  `options.remember` defaults to true; a workspace's own stored choice is applied with false so it
 *  does not overwrite the session preference that legacy workspaces still fall back to. */
export function setDeterrence(next, options = {}) {
    const source = next && typeof next === 'object' ? next : {};
    const requested = source.form;
    const form = requested === 'peaked' ? 'peaked' : requested === 'power' ? 'power' : _deterrence.form;
    const resolved = form === 'peaked'
        ? {
            form: 'peaked',
            peakMin: Number(source.peakMin) > 0 ? Number(source.peakMin) : undefined,
            decay: Number(source.decay) > 0 ? Number(source.decay) : undefined
        }
        : { form: 'power' };
    const changed = deterrenceSignature(resolved) !== deterrenceSignature(_deterrence)
        || observedAnchorSignature() !== deterrenceSignature(anchoredDeterrence(resolved));
    _deterrence = resolved;
    if (options.remember !== false) rememberDeterrence(resolved);
    if (changed) _cache = { sig: null, result: null };
    return getDeterrence();
}

/**
 * Record (or clear) the OBSERVED average bus trip length - boarding to alighting - and drop anything
 * cached against the previous anchor. Passing null, an empty string or a non-positive number clears
 * it back to "never measured", which is the honest resting state: an unmeasured anchor must not
 * linger as a number the app then reports as if it had been observed.
 */
export function setObservedTripKm(km) {
    const n = Number(km);
    const value = Number.isFinite(n) && n > 0 ? n : null;
    if (!state.modelConstants) state.modelConstants = {};
    const changed = (state.modelConstants.observedTripKm ?? null) !== value;
    state.modelConstants.observedTripKm = value;
    if (changed) _cache = { sig: null, result: null };
    return getDeterrence();
}

/** The peak actually in force, including an anchor that arrived from the workspace rather than a call. */
function observedAnchorSignature() {
    return deterrenceSignature(anchoredDeterrence(_deterrence));
}

function deterrenceSignature(deterrence = _deterrence) {
    if (deterrence?.form !== 'peaked') return 'power';
    const peak = Number(deterrence.peakMin);
    return `peaked:${Number.isFinite(peak) && peak > 0 ? peak.toFixed(4) : 'default'}:${deterrence.decay ?? 'default'}`;
}

function decayExponent() {
    const raw = Number(state?.sliders?.b2);
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_DECAY;
}

function initialDemandEnabled() {
    if (typeof window === 'undefined' || !window.location) return false;
    const params = new URLSearchParams(window.location.search);
    // The demand model is the primary allocation. The legacy coverage path is
    // a developer comparison only: ?legacy=1 (or ?coverage=1) forces it.
    if (params.get('legacy') === '1' || params.get('coverage') === '1') return false;
    if (params.get('demand') === '0') return false;
    return true;
}

let _enabled = initialDemandEnabled();
let _rate = DEFAULT_RATE;
let _maxAccessWalkKm = DEFAULT_MAX_ACCESS_KM;

/**
 * The walk radius actually in force.
 *
 * It used to be a constant of 1 km that nothing in the UI mentioned, so the reach of every stop was
 * a number nobody could see or change without the console. It now follows the workspace:
 * `modelConstants.walkAccessKm` when the user has set one, otherwise the trip-length "full demand"
 * distance from the calibration panel - the distance at which the model already says a trip is worth
 * making in full. Following it rather than duplicating it means the default is derived from a number
 * the owner can see, and setting the field makes the choice explicit and persisted.
 */
export function walkAccessKmInForce() {
    const explicit = Number(typeof state !== 'undefined' ? state?.modelConstants?.walkAccessKm : NaN);
    if (Number.isFinite(explicit) && explicit > 0) return explicit;
    const derived = Number(typeof state !== 'undefined' ? state?.tripPenalty?.fullKm : NaN);
    if (Number.isFinite(derived) && derived > 0) return derived;
    return _maxAccessWalkKm;
}
let _cache = { sig: null, result: null };

export function isDemandModelEnabled() {
    return _enabled;
}

export function setDemandModelEnabled(enabled) {
    const next = !!enabled;
    if (next === _enabled) return;
    _enabled = next;
    _cache = { sig: null, result: null };
}

export function getDemandRate() {
    const stored = typeof state !== 'undefined' ? Number(state && state.demandRate) : NaN;
    return Number.isFinite(stored) && stored > 0 ? stored : _rate;
}

export function setDemandRate(rate) {
    const n = Number(rate);
    if (!Number.isFinite(n) || n <= 0) return getDemandRate();
    const previous = getDemandRate();
    _rate = n;
    if (typeof state !== 'undefined' && state) state.demandRate = n;
    if (n !== previous) _cache = { sig: null, result: null };
    return getDemandRate();
}

export function getMaxAccessWalkKm() {
    return walkAccessKmInForce();
}

/**
 * Set the walk radius explicitly. It writes the PERSISTED field, not a module variable: a console call
 * and an edit in the panel are the same act, so they cannot disagree, and the value survives a reload
 * and travels with an export. `null` or junk clears it back to "follow the full-demand distance".
 */
export function setMaxAccessWalkKm(km) {
    if (typeof state === 'undefined') {
        const n = Number(km);
        if (Number.isFinite(n) && n > 0 && n !== _maxAccessWalkKm) {
            _maxAccessWalkKm = n;
            _cache = { sig: null, result: null };
        }
        return getMaxAccessWalkKm();
    }
    if (!state.modelConstants) state.modelConstants = {};
    const n = Number(km);
    const value = Number.isFinite(n) && n > 0 ? n : null;
    const previous = walkAccessKmInForce();
    state.modelConstants.walkAccessKm = value;
    if (walkAccessKmInForce() !== previous) _cache = { sig: null, result: null };
    return getMaxAccessWalkKm();
}

export function getDemandWiringSettings() {
    return {
        enabled: _enabled,
        rate: getDemandRate(),
        maxAccessWalkKm: walkAccessKmInForce(),
        version: DEMAND_WIRING_VERSION
    };
}

function placeSignature(places) {
    return (places || []).map(p => {
        const c = p.centroid || {};
        return `${p.id}:${Number(c.lat).toFixed(6)}:${Number(c.lon).toFixed(6)}`;
    }).join('|');
}

function wireSignature(places, zones) {
    // The period split is part of what is cached: a day type or profile edit changes WHEN
    // the cached legs happen, so reusing the cached matrices would quietly serve the old
    // day's clock. Flat profiles make the split identical, but the signature must not rely
    // on that — slice (c) switches real profiles on behind the same cache.
    return `v${DEMAND_WIRING_VERSION}|rate=${getDemandRate()}|e=${decayExponent()}|walk=${walkAccessKmInForce()}|z=${zones?.signature || 'none'}|p=${placeSignature(places)}|${periodSignature()}|d=${observedAnchorSignature()}`;
}

/**
 * All places a zone can reach on foot, nearest first. The first entry is the
 * primary access point; the rest compete through a distance-decay weight.
 * Returns [{ place, placeId, distanceKm, weight }].
 */
function accessCandidates(zone, places, maxKm) {
    const c = zone?.centroid;
    if (!c) return [];
    const found = [];
    for (let i = 0; i < places.length; i++) {
        const p = places[i];
        const pc = p?.centroid;
        if (!pc) continue;
        const km = getDistance(c.lat, c.lon, pc.lat, pc.lon);
        if (!Number.isFinite(km) || km > maxKm) continue;
        found.push({ place: p, placeId: p.id, distanceKm: km, weight: Math.exp(-km / ACCESS_DECAY_KM) });
    }
    found.sort((a, b) => a.distanceKm - b.distanceKm || String(a.placeId).localeCompare(String(b.placeId)));
    return found.slice(0, MAX_ACCESS_CANDIDATES);
}

function normalizeAccess(candidates) {
    const sum = candidates.reduce((acc, c) => acc + c.weight, 0);
    if (!(sum > 0)) return candidates;
    for (const c of candidates) c.weight /= sum;
    return candidates;
}

function addFlow(matrix, fromId, toId, tours) {
    if (!matrix[fromId]) matrix[fromId] = {};
    matrix[fromId][toId] = (matrix[fromId][toId] || 0) + tours;
}

/**
 * Build a directed place-pair one-way demand matrix from zone tours.
 *
 * Each tour H_ij becomes two one-way legs: i→j and j→i. Therefore the matrix
 * sum is 2 × allocated tours, and the transit one-way total is control
 * population × rate minus the excluded access share.
 *
 * `zones` is the result object from computeDemandZones() (or a synthetic
 * equivalent with { ready, zones, signature }).
 */
export function buildDemandPlaceOD({ places, zones, rate = getDemandRate(), maxAccessWalkKm = walkAccessKmInForce(), elasticity = decayExponent(), eligible, deterrence = _deterrence } = {}) {
    if (!zones?.ready || !Array.isArray(zones.zones)) {
        return { ready: false, reason: zones?.reason || 'Demand zones are not ready.' };
    }
    const placeList = places || [];
    if (!placeList.length) {
        return { ready: false, reason: 'No places to attach demand to.' };
    }

    const list = zones.zones;
    const indexById = new Map();
    for (let i = 0; i < list.length; i++) indexById.set(list[i].id, i);

    const access = new Array(list.length);
    const accessIdSets = new Array(list.length);
    const mapping = new Array(list.length).fill(null);
    let originsNoAccess = 0;
    let destinationsNoAccess = 0;
    let originPopulationNoAccess = 0;
    let attractionMassNoAccess = 0;
    let multiAccessZones = 0;
    let accessCandidateTotal = 0;

    for (let i = 0; i < list.length; i++) {
        const zone = list[i];
        const candidates = normalizeAccess(accessCandidates(zone, placeList, maxAccessWalkKm));
        access[i] = candidates;
        accessIdSets[i] = new Set(candidates.map(c => c.placeId));
        mapping[i] = candidates[0]?.placeId || null;
        if (candidates.length === 0) {
            if ((Number(zone.population) || 0) > 0) {
                originsNoAccess++;
                originPopulationNoAccess += Number(zone.population) || 0;
            }
            if ((Number(zone.attractionMass) || 0) > 0) {
                destinationsNoAccess++;
                attractionMassNoAccess += Number(zone.attractionMass) || 0;
            }
            continue;
        }
        accessCandidateTotal += candidates.length;
        if (candidates.length > 1) multiAccessZones++;
    }

    const matrix = {};
    // The PRODUCTION-DIRECTED tour matrix: one entry per tour, in the direction its residents
    // travel (origin place -> destination place). `matrix` above is the LEG matrix and cannot
    // stand in for it: it receives both legs of every tour, so it is symmetric by construction
    // (matrix[A][B] === matrix[B][A]) and every pair would look like a balanced partnership.
    // The partner view needs the asymmetry, so keep it here; the allocation keeps using `matrix`.
    const tourMatrix = {};
    const placeById = new Map();
    for (const p of placeList) placeById.set(p.id, p);
    // 2.4.2: every leg is also written into one matrix per reporting period. The daily matrix
    // above stays authoritative and is untouched, so switching a period on can never change a
    // daily total — the period matrices are a second VIEW of the same legs, not a second solve.
    // A place missing from the table (nothing to mix) simply contributes no period split, which
    // is counted in stats.periodFallbacks rather than silently dropping its trips.
    const periodInfo = placePeriodShareTable(placeList);
    const periodList = periodInfo.periods;
    const periodMatrices = periodList.map(() => ({}));
    const attractionToursByZone = new Float64Array(list.length);
    const eligibleAttractionToursByZone = new Float64Array(list.length);
    let shortTripExcludedTours = 0;
    let samePlaceExcludedTours = 0;

    const eligibleFn = (origin, destination) => {
        const oi = indexById.get(origin.id);
        const di = indexById.get(destination.id);
        if (oi == null || di == null) return false;
        const origins = access[oi];
        const destinations = access[di];
        if (!origins.length || !destinations.length) return false;
        // At least one origin/destination access-point pair must be distinct.
        // This is checked on zones, before allocation; individual same-place
        // pairs are removed later rather than renormalising the whole zone away.
        if (!destinations.some(d => !accessIdSets[oi].has(d.placeId))) return false;
        return typeof eligible === 'function' ? !!eligible(origin, destination) : true;
    };

    // Place-pair distance/ramp cache. Access candidates are stops/places, so
    // the pair space is tiny (~places²), while zone pairs are millions.
    const pairRampCache = new Map();
    const pairRamp = (originPlace, destinationPlace) => {
        const key = `${originPlace.id}||${destinationPlace.id}`;
        let cached = pairRampCache.get(key);
        if (cached) return cached;
        const a = originPlace?.centroid;
        const b = destinationPlace?.centroid;
        const km = (a && b) ? getDistance(a.lat, a.lon, b.lat, b.lon) : null;
        cached = { km, ramp: km == null ? 1 : tripLengthMultiplier(km) };
        pairRampCache.set(key, cached);
        return cached;
    };

    const summary = streamOriginTours(list, { rate, elasticity, deterrence, eligible: eligibleFn }, (originResult, i) => {
        const origins = access[i];
        if (!origins.length) return;

        // First spread each destination zone's tours across that zone's
        // attraction-end access places. This is independent of the origin, so
        // the result collapses to at most one bucket per destination place.
        // Latent attraction: every destination that received a share before
        // the access/mode filter. This is the demand-zone destination layer.
        for (const d of (originResult.allDestinations || originResult.destinations)) {
            const j = indexById.get(d.zoneId);
            if (j != null) attractionToursByZone[j] += d.tours;
        }

        const byDestPlace = {};
        for (const d of originResult.destinations) {
            const j = indexById.get(d.zoneId);
            if (j == null) continue;
            // Accessible attraction, used for the place-pair matrix.
            eligibleAttractionToursByZone[j] += d.tours;
            const destinations = access[j];
            for (const destCandidate of destinations) {
                byDestPlace[destCandidate.placeId] =
                    (byDestPlace[destCandidate.placeId] || 0) + d.tours * destCandidate.weight;
            }
        }

        // Then spread each destination-place bucket over the origin candidates,
        // excluding the destination place itself. This is the same allocation
        // as a full origin×destination pair product, but avoids a pair loop per
        // destination zone.
        for (const dp in byDestPlace) {
            const toursAtDest = byDestPlace[dp];
            const destPlace = placeById.get(dp);
            const valid = origins.filter(c => c.placeId !== dp);
            const weightSum = valid.reduce((sum, c) => sum + c.weight, 0);
            if (!(weightSum > 0)) {
                // This origin can only reach the destination through the same
                // place: the trip is walk/other, not a transit boarding.
                samePlaceExcludedTours += toursAtDest;
                continue;
            }
            for (const c of valid) {
                const candidateTours = toursAtDest * (c.weight / weightSum);
                const { km, ramp } = pairRamp(c.place, destPlace);
                // Short-trip ramp is applied at the access-place level, never to
                // zone centroids. Tours below the ramp are walk/other, not transit.
                const tours = candidateTours * ramp;
                shortTripExcludedTours += candidateTours - tours;
                if (!(tours > 0)) continue;
                // One tour = outbound i→j plus return j→i.
                addFlow(matrix, c.placeId, dp, tours);
                addFlow(matrix, dp, c.placeId, tours);
                // The tour itself, counted once, in its own direction.
                addFlow(tourMatrix, c.placeId, dp, tours);
                const shares = periodInfo.byPlace.get(dp);
                if (shares) {
                    // The journey time moves the DEPARTURE earlier, because the destination's
                    // incoming profile says when people must BE there, not when they leave home
                    // (owner, 2026-02-19). Each pair has its own journey, so a distant origin
                    // leaves earlier and the network's peak spreads instead of spiking.
                    const shift = journeyShiftSlots(km);
                    const departing = shift > 0
                        ? departureSlotShares(dp, shares.inSlots, shift, periodList)
                        : shares.in;
                    for (let p = 0; p < periodList.length; p++) {
                        // The leg towards the place is timed by its incoming profile, shifted back
                        // by the journey; the leg back is timed by its outgoing profile, unshifted,
                        // because that leg starts when the place releases people.
                        const arriving = departing[p];
                        if (arriving > 0) addFlow(periodMatrices[p], c.placeId, dp, tours * arriving);
                        const leaving = shares.out[p];
                        if (leaving > 0) addFlow(periodMatrices[p], dp, c.placeId, tours * leaving);
                    }
                }
            }
        }
    });

    let matrixSum = 0;
    for (const op in matrix) {
        for (const dp in matrix[op]) matrixSum += matrix[op][dp];
    }

    const periodPayload = periodList.map((period, index) => {
        const m = periodMatrices[index];
        let sum = 0;
        for (const op in m) {
            for (const dp in m[op]) sum += m[op][dp];
        }
        return { id: period.id, label: period.label, emoji: period.emoji, from: period.from, to: period.to, matrix: m, matrixSum: sum };
    });

    return {
        ready: true,
        version: DEMAND_WIRING_VERSION,
        rate,
        maxAccessWalkKm,
        matrix,
        // One entry per tour, origin place -> destination place. Read by the partner view; never
        // by the allocation, which needs the two-leg matrix.
        tourMatrix,
        // 2.4.2: the same legs seen through the reporting periods, summing back to `matrix`.
        periods: periodPayload,
        mapping,
        access,
        summary,
        zoneAttractionTours: Array.from(eligibleAttractionToursByZone),
        zoneAttractionToursAll: Array.from(attractionToursByZone),
        zoneProductionTours: list.map(z => (Number(z.population) || 0) * rate / 2),
        signature: wireSignature(placeList, zones),
        stats: {
            zoneCount: list.length,
            periodFallbacks: periodInfo.fallbacks,
            originNoAccess: originsNoAccess,
            destinationNoAccess: destinationsNoAccess,
            originPopulationNoAccess,
            attractionMassNoAccess,
            multiAccessZones,
            accessCandidateTotal,
            controlOneWayTrips: summary.totalProductionTours * 2,
            allocatedOneWayTrips: matrixSum,
            excludedOneWayTrips: (summary.totalExcludedTours + samePlaceExcludedTours + shortTripExcludedTours) * 2,
            shortTripExcludedOneWayTrips: shortTripExcludedTours * 2,
            samePlaceExcludedOneWayTrips: samePlaceExcludedTours * 2,
            matrixSum
        }
    };
}

/**
 * Current enabled wiring result, or {ready:false} when disabled/unavailable.
 * The result is cached by zone signature, places, rate and access threshold.
 */
export function getDemandPlaceOD({ places, force = false } = {}) {
    if (!_enabled) return { ready: false, reason: 'Demand model is disabled.', enabled: false };
    const zones = computeDemandZones();
    if (!zones.ready) {
        return { ready: false, reason: zones.reason || 'Demand zones are not ready.', enabled: true };
    }
    const sig = wireSignature(places || [], zones);
    if (!force && _cache.result && _cache.sig === sig) return _cache.result;
    const result = buildDemandPlaceOD({
        places: places || [],
        zones,
        rate: getDemandRate(),
        maxAccessWalkKm: walkAccessKmInForce()
    });
    result.signature = sig;
    _cache = { sig, result };
    return result;
}

/** Short signature for allocation cache invalidation. */
export function getDemandWiringSignature(places) {
    if (!_enabled) return 'off';
    const zones = computeDemandZones();
    return wireSignature(places || [], zones);
}

if (typeof window !== 'undefined') {
    window.setDemandModelEnabled = setDemandModelEnabled;
    window.isDemandModelEnabled = isDemandModelEnabled;
    window.setDemandRate = setDemandRate;
    window.setMaxAccessWalkKm = setMaxAccessWalkKm;
    window.getMaxAccessWalkKm = getMaxAccessWalkKm;
    window.getDemandWiringSettings = getDemandWiringSettings;
    window.getDemandPlaceOD = getDemandPlaceOD;
    window.setDeterrence = setDeterrence;
    window.getDeterrence = getDeterrence;
    window.setObservedTripKm = setObservedTripKm;
}
