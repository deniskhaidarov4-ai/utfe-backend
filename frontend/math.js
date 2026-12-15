// math.js — v2.3.10: pure model code. DOM rendering moved to render.js and
// re-exported for backward compatibility.
import { state } from './state.js';
import { computeRouteOD } from './allocation.js';
import { computeRawOD } from './places.js';

export { computeRouteOD, getValidSegments, computeLegs, getProposedMaximalDemand, getNetworkSummary } from './allocation.js';
export { legLabel, tripLengthMultiplier } from './utils.js';
export { recalculateModel } from './render.js';

// Restored for voronoi.js compatibility
export function bumpModelVersion() {
    state.modelVersion = (state.modelVersion || 0) + 1;
}

export function bumpStopVersion(stopId) {
    const s = state.stopDatabase[stopId];
    if (s) s.dataVersion = (s.dataVersion || 0) + 1;
}

export function bumpSegmentCacheVersion() {
    state.segmentCacheVersion = (state.segmentCacheVersion || 0) + 1;
}

export function invalidateSegmentsForStop(stopId) {
    for (const key in state.segmentCache) {
        const parts = key.split('||');
        if (parts[0] === stopId || parts[1] === stopId) {
            delete state.segmentCache[key];
        }
    }
    for (const key in state.segmentOverrides) {
        const parts = key.split('||');
        if (parts[0] === stopId || parts[1] === stopId) {
            delete state.segmentOverrides[key];
        }
    }
    const s = state.stopDatabase[stopId];
    if (s) {
        delete s.trajectoryLat;
        delete s.trajectoryLon;
    }
}

export function getAffectedSegmentKeys(stopId) {
    const keys = new Set();
    for (let op in state.operators) {
        const routes = state.operators[op].routes || {};
        for (let rte in routes) {
            const refs = routes[rte].stopRefs || [];
            for (let i = 0; i < refs.length; i++) {
                if (refs[i].id !== stopId) continue;
                if (i > 0) keys.add(`${refs[i-1].id}||${stopId}`);
                if (i < refs.length - 1) keys.add(`${stopId}||${refs[i+1].id}`);
            }
        }
    }
    return keys;
}

export function solveBeta0() {
    let sumObserved = 0;
    let count = 0;
    for (const op in state.operators) {
        for (const rte in state.operators[op].routes) {
            const route = state.operators[op].routes[rte];
            if (route.category !== 'current') continue;
            const annual = parseFloat(route.annualRidership) || 0;
            if (annual <= 0) continue;
            sumObserved += annual / 365;
            count++;
        }
    }
    if (sumObserved <= 0) return null;

    const servedPairs = new Set();
    for (const op in state.operators) {
        for (const rte in state.operators[op].routes) {
            const route = state.operators[op].routes[rte];
            if (route.category !== 'current') continue;
            const od = computeRouteOD(op, rte);
            if (!od) continue;
            for (const pk of od.servedPlacePairs) servedPairs.add(pk);
        }
    }
    const { matrix: rawOD } = computeRawOD();
    let sumRaw = 0;
    for (const pk of servedPairs) {
        const [op_, dp_] = pk.split('||');
        sumRaw += rawOD[op_]?.[dp_] || 0;
    }
    if (sumRaw <= 0) return null;

    const currentB0 = state.sliders?.b0 ?? 1.5;
    return { solved: currentB0 * sumObserved / sumRaw, count, servedPairs: servedPairs.size };
}