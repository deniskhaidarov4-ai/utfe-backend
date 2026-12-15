import { state, POI_CATEGORIES } from './state.js';
import { fetchRoadPath, fetchStopDataBatch } from './api.js';
import { bumpStopVersion, getAffectedSegmentKeys, invalidateSegmentsForStop, bumpSegmentCacheVersion, recalculateModel } from './math.js';
import { drawAllRoutes } from './map.js';
import { getRawJSONPopulation, isPopulationGridLoaded } from './grid.js';
import { getBaselineData, getEffectivePopulation } from './baseline.js';
import { setBusyLabel } from './busy.js';

// ── Path healing ──
let isUpdatingPaths = false;
const pendingRouteQueue = [];   // v2.3.11.1.2 — FIFO queue for multi-route refetch

async function doUpdateRoutePaths(op, rte) {
    const route = state.operators[op]?.routes?.[rte];
    if (!route) return;
    let pathsUpdated = false; 
    for (let i = 0; i < route.stopRefs.length - 1; i++) {
        const s1 = state.stopDatabase[route.stopRefs[i].id]; 
        const s2 = state.stopDatabase[route.stopRefs[i+1].id];
        if (!s1 || !s2) continue;
        const key = `${route.stopRefs[i].id}||${route.stopRefs[i+1].id}`;
        if (!state.segmentOverrides[key] && !state.segmentCache[key]) { 
            if (pathsUpdated) await new Promise(r => setTimeout(r, 1100)); 
            const p1 = { lat: s1.trajectoryLat !== undefined ? s1.trajectoryLat : s1.lat, lon: s1.trajectoryLon !== undefined ? s1.trajectoryLon : s1.lon };
            const p2 = { lat: s2.trajectoryLat !== undefined ? s2.trajectoryLat : s2.lat, lon: s2.trajectoryLon !== undefined ? s2.trajectoryLon : s2.lon };
            const path = await fetchRoadPath(p1, p2); 
            if (path) { state.segmentCache[key] = path; pathsUpdated = true; }
        }
    }
    if (pathsUpdated) {
        bumpSegmentCacheVersion(); drawAllRoutes(); recalculateModel(); window.saveState?.();
    }
}

// v2.3.11.1.2 (Fix B): updateRoutePaths now accepts (op, rte) so callers
// can refetch non-active routes after a shared-waypoint edit. No-arg calls
// default to the active route (unchanged behavior). Concurrent calls are
// queued FIFO instead of overwriting a single pending slot.
export async function updateRoutePaths(op, rte) {
    if (op === undefined) op = state.activeOperatorName;
    if (rte === undefined) rte = state.activeRouteName;
    if (!op || !rte) return;
    if (isUpdatingPaths) {
        pendingRouteQueue.push({ op, rte });
        return;
    }
    isUpdatingPaths = true;
    state.pendingFetches++;
    setBusyLabel('road', "Fetching road path");
    try {
        await doUpdateRoutePaths(op, rte);
        while (pendingRouteQueue.length > 0) {
            const next = pendingRouteQueue.shift();
            await doUpdateRoutePaths(next.op, next.rte);
        }
    } finally {
        state.pendingFetches--; setBusyLabel('road', null); isUpdatingPaths = false;
    }
}

// ── Segment refresh ──
let isRefreshingSegments = false;
const pendingDirtyStops = new Set();

async function doRefreshForStop(stopId) {
    if (!state.stopDatabase[stopId]) return;
    const keys = getAffectedSegmentKeys(stopId);
    invalidateSegmentsForStop(stopId);
    let fetched = 0;
    for (const key of keys) {
        if (state.segmentOverrides[key]) continue;
        if (state.segmentCache[key]) continue;
        const parts = key.split('||');
        const s1 = state.stopDatabase[parts[0]];
        const s2 = state.stopDatabase[parts[1]];
        if (!s1 || !s2) continue;
        if (fetched > 0) await new Promise(r => setTimeout(r, 1100));
        const p1 = { lat: s1.trajectoryLat !== undefined ? s1.trajectoryLat : s1.lat, lon: s1.trajectoryLon !== undefined ? s1.trajectoryLon : s1.lon };
        const p2 = { lat: s2.trajectoryLat !== undefined ? s2.trajectoryLat : s2.lat, lon: s2.trajectoryLon !== undefined ? s2.trajectoryLon : s2.lon };
        const path = await fetchRoadPath(p1, p2);
        if (path && Array.isArray(path) && path.length >= 2) { state.segmentCache[key] = path; fetched++; }
    }
    if (fetched > 0) bumpSegmentCacheVersion();
    drawAllRoutes(); recalculateModel();
    if (fetched > 0) window.saveState?.();
}

export async function refreshAffectedSegments(stopId) {
    if (isRefreshingSegments) { pendingDirtyStops.add(stopId); invalidateSegmentsForStop(stopId); return; }
    isRefreshingSegments = true;
    state.pendingFetches++;
    setBusyLabel('road', "Fetching road path");
    try {
        let currentId = stopId;
        while (currentId) {
            try { await doRefreshForStop(currentId); } catch (e) { console.error(e); }
            if (pendingDirtyStops.size > 0) {
                currentId = pendingDirtyStops.values().next().value;
                pendingDirtyStops.delete(currentId);
            } else currentId = null;
        }
    } finally {
        state.pendingFetches--; setBusyLabel('road', null); isRefreshingSegments = false;
    }
}

// ── Population backfill ──
export function showPopulationErrorBanner() {
    const banner = document.getElementById('populationErrorBanner');
    if (banner) banner.style.display = 'block';
}

let isBackfillingJSON = false;
let backfillJSONQueued = false;

// v2.3.11.1.3 (C5): conservative diff-update backfill.
//
// For each stop, compare current state against fresh getBaselineData()
// output. Strict equality on every field — no epsilon, no assumptions.
// getBaselineData() is deterministic (same lat/lon + same grids + same
// offsets → bit-identical output), so if all 21 fields match, the stop
// genuinely has not changed and no write is needed.
//
// Skipping the write also skips bumpStopVersion(id), which means
// dataVersion stays put, which means the downstream caches (places, rawOD,
// allocation) do NOT invalidate. That downstream recompute is where most
// of the user-visible lag on weight changes actually lives — the field
// writes themselves are cheap. So the diff has outsize impact on
// perceived speed.
//
// When in doubt → write. All comparisons are ===. No fuzzy matching.
export async function backfillPopulationFromJSON() {
    if (!isPopulationGridLoaded()) return;
    if (isBackfillingJSON) { backfillJSONQueued = true; return; }
    isBackfillingJSON = true;
    let updated = 0;
    let scanned = 0;
    try {
        for (let id in state.stopDatabase) {
            const s = state.stopDatabase[id];
            if (!s || s.isWaypoint) continue;
            if (isNaN(s.lat) || isNaN(s.lon)) continue;
            scanned++;

            const bl = getBaselineData(s.lat, s.lon);
            if (bl) {
                // Strict equality on all 21 tracked fields. If everything matches,
                // the stop is truly unchanged — skip write + version bump.
                const changed =
                    s.rawPopulation !== bl.rawPopulation ||
                    s.population !== bl.effectivePopulation ||
                    s.residentialRatio !== bl.residentialRatio ||
                    s.poisSource !== 'baseline' ||
                    s.populationSource !== 'json' ||
                    s.populationSourceReason !== null ||
                    POI_CATEGORIES.some(cat =>
                        s['pois_' + cat] !== bl['pois_' + cat] ||
                        s['pois_attraction_' + cat] !== bl['pois_attraction_' + cat]
                    );

                if (!changed) continue;

                s.rawPopulation = bl.rawPopulation;
                s.population = bl.effectivePopulation;
                s.residentialRatio = bl.residentialRatio;
                for (const cat of POI_CATEGORIES) {
                    s['pois_' + cat] = bl['pois_' + cat];
                    s['pois_attraction_' + cat] = bl['pois_attraction_' + cat];
                }
                s.poisSource = 'baseline';
                s.populationSource = 'json';
                s.populationSourceReason = null;
                bumpStopVersion(id); updated++;
            } else {
                // Out-of-baseline-bounds path (raw JSON only). Same strict
                // equality: only write if something actually differs.
                const rawPop = getRawJSONPopulation(s.lat, s.lon);
                if (rawPop === null) continue;
                const effPop = getEffectivePopulation(s.lat, s.lon);
                const newPop = effPop !== null ? effPop : rawPop;

                const changed =
                    s.rawPopulation !== rawPop ||
                    s.population !== newPop ||
                    s.populationSource !== 'json' ||
                    s.populationSourceReason !== null;

                if (!changed) continue;

                s.rawPopulation = rawPop;
                s.population = newPop;
                s.populationSource = 'json';
                s.populationSourceReason = null;
                bumpStopVersion(id); updated++;
            }
        }
        if (updated > 0) { recalculateModel(); window.saveState?.(); }
        console.log(`[Backfill] ${scanned} scanned, ${updated} updated, ${scanned - updated} unchanged`);
    } finally { isBackfillingJSON = false; }
    drawAllRoutes(); updateRetryButton();
    if (backfillJSONQueued) { backfillJSONQueued = false; await backfillPopulationFromJSON(); }
}

// ── Retry missing OSM data ──
let isRetryingOsm = false;
let retryAbortController = null;

export function countMissingOsmStops() {
    let count = 0;
    for (let id in state.stopDatabase) {
        const s = state.stopDatabase[id];
        if (!s || s.isWaypoint) continue;
        if (isNaN(s.lat) || isNaN(s.lon)) continue;
        if (s.poisSource === 'osm') continue;
        if (s.poisSource === 'baseline') continue;
        count++;
    }
    return count;
}

export async function retryMissingOsmData() {
    if (isRetryingOsm) return;
    const missing = [];
    for (let id in state.stopDatabase) {
        const s = state.stopDatabase[id];
        if (!s || s.isWaypoint) continue;
        if (isNaN(s.lat) || isNaN(s.lon)) continue;
        if (s.poisSource === 'osm' || s.poisSource === 'baseline') continue;
        missing.push({ id, lat: s.lat, lon: s.lon });
    }
    if (missing.length === 0) return;

    isRetryingOsm = true;
    state.pendingFetches++;
    const controller = new AbortController();
    retryAbortController = controller;
    updateRetryButton(0, missing.length);
    setBusyLabel('retry', `Retrying OSM (0/${missing.length})`);

    let updated = 0;
    const processResult = (idx, r) => {
        if (!r) return;
        const id = missing[idx].id;
        const s = state.stopDatabase[id];
        if (!s) return;
        if (r.poisSource === 'osm') {
            s.rawPopulation = r.rawPopulation;
            s.population = r.population;
            s.populationSource = r.populationSource;
            s.residentialRatio = r.residentialRatio;
            for (const cat of POI_CATEGORIES) {
                s['pois_' + cat] = r['pois_' + cat];
                s['pois_attraction_' + cat] = r['pois_attraction_' + cat];
            }
            s.poisSource = r.poisSource;
            bumpStopVersion(id); updated++;
        }
    };

    try {
        await fetchStopDataBatch(missing, (done, total) => {
            if (controller.signal.aborted) return;
            updateRetryButton(done, total);
            setBusyLabel('retry', `Retrying OSM (${done}/${total})`);
        }, processResult, controller.signal);
    } catch (e) { if (e.name !== 'AbortError') console.error("Retry error:", e); }
    finally {
        if (updated > 0) { drawAllRoutes(); recalculateModel(); window.saveState?.(); }
        state.pendingFetches--; isRetryingOsm = false;
        retryAbortController = null;
        setBusyLabel('retry', null);
        updateRetryButton();
    }
}

export function updateRetryButton(done, total) {
    const btn = document.getElementById('retryMissingOsmBtn');
    if (!btn) return;
    if (isRetryingOsm) {
        btn.innerText = `⏹ Stop Retrying (${done || 0}/${total || 0})…`;
        btn.disabled = false; btn.style.display = 'block'; return;
    }
    if (typeof done === 'number' && typeof total === 'number' && total > 0 && done < total) {
        btn.innerText = `🔄 Retrying (${done}/${total})…`; btn.style.display = 'block'; return;
    }
    const count = countMissingOsmStops();
    if (count === 0) { btn.style.display = 'none'; btn.disabled = false; }
    else { btn.style.display = 'block'; btn.disabled = false; btn.innerText = `🔄 Retry Missing OSM Data (${count})`; }
}

document.getElementById('retryMissingOsmBtn')?.addEventListener('click', async () => {
    if (isRetryingOsm) { if (retryAbortController) retryAbortController.abort(); return; }
    await retryMissingOsmData();
});

window.updateRoutePaths = updateRoutePaths;
window.refreshAffectedSegments = refreshAffectedSegments;
window.backfillPopulationFromJSON = backfillPopulationFromJSON;
window.retryMissingOsmData = retryMissingOsmData;
window.countMissingOsmStops = countMissingOsmStops;
window.updateRetryButton = updateRetryButton;