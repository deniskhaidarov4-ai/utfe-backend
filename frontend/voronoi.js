// voronoi.js — v2.3.6: Voronoi orchestration extracted from app.js.

import { state } from './state.js';
import { populationGrid } from './grid.js';
import { computeVoronoiExclusiveAsync } from './geometry.js';
import { bumpModelVersion, bumpStopVersion, recalculateModel } from './math.js';
import { drawAllRoutes } from './map.js';
import { setBusyLabel } from './busy.js';

let _voronoiJob = null;
let _voronoiDebounce = null;
let _voronoiPendingRerun = false;
let _voronoiGeneration = 0;

export function countPendingVoronoi() {
    let n = 0;
    for (const id in state.stopDatabase) {
        const s = state.stopDatabase[id];
        if (!s || s.isWaypoint) continue;
        if (s.exclusivePopulation === undefined) n++;
    }
    return n;
}

export function updateVoronoiPendingUI() {
    const banner = document.getElementById('voronoiPendingBanner');
    if (!banner) return;
    const pending = countPendingVoronoi();
    if (pending === 0) {
        banner.style.display = 'none';
    } else {
        banner.style.display = 'block';
        const text = document.getElementById('voronoiPendingText');
        if (text) text.innerText = pending;
    }
}

export async function runVoronoiRecompute() {
    if (_voronoiJob) {
        _voronoiPendingRerun = true;
        return;
    }
    if (!populationGrid) return;

    const stops = [];
    for (const id in state.stopDatabase) {
        const s = state.stopDatabase[id];
        if (!s || s.isWaypoint) continue;
        const lat = parseFloat(s.lat);
        const lon = parseFloat(s.lon);
        if (isNaN(lat) || isNaN(lon)) continue;
        stops.push({ id, lat, lon });
    }
    if (stops.length === 0) { updateVoronoiPendingUI(); return; }

    const gen = ++_voronoiGeneration;
    _voronoiJob = { gen };
    const isCancelled = () => _voronoiGeneration !== gen;

    setBusyLabel('voronoi', `Refining places (0%)`);
    updateVoronoiPendingUI();

    try {
        const exclusive = await computeVoronoiExclusiveAsync(stops, populationGrid, state.populationGridOffset, (done, total) => {
            if (isCancelled()) return;
            const pct = Math.floor(done / total * 100);
            setBusyLabel('voronoi', `Refining places (${pct}%)`);
        }, isCancelled);

        if (isCancelled() || !exclusive) return;

        let changed = false;
        for (const id in exclusive) {
            const s = state.stopDatabase[id];
            if (!s) continue;
            if (s.exclusivePopulation !== exclusive[id]) {
                s.exclusivePopulation = exclusive[id];
                bumpStopVersion(id);
                changed = true;
            }
        }
        if (changed) {
            bumpModelVersion();
            drawAllRoutes();
            recalculateModel();
            window.saveState?.();
        }
    } catch (e) {
        console.error("Voronoi recompute failed:", e);
    } finally {
        if (_voronoiJob && _voronoiJob.gen === gen) {
            _voronoiJob = null;
            setBusyLabel('voronoi', null);
            updateVoronoiPendingUI();
            if (_voronoiPendingRerun) {
                _voronoiPendingRerun = false;
                setTimeout(() => runVoronoiRecompute(), 0);
            }
        }
    }
}

export async function cancelVoronoiAndWait() {
    if (_voronoiDebounce) { clearTimeout(_voronoiDebounce); _voronoiDebounce = null; }
    _voronoiPendingRerun = false;
    if (!_voronoiJob) return;
    const targetGen = _voronoiJob.gen;
    _voronoiGeneration++;
    while (_voronoiJob && _voronoiJob.gen === targetGen) {
        await new Promise(r => setTimeout(r, 25));
    }
    _voronoiPendingRerun = false;
}

export function scheduleVoronoiRecompute() {
    if (_voronoiDebounce) clearTimeout(_voronoiDebounce);
    updateVoronoiPendingUI();
    _voronoiDebounce = setTimeout(() => {
        _voronoiDebounce = null;
        runVoronoiRecompute();
    }, 1500);
}

window.scheduleVoronoiRecompute = scheduleVoronoiRecompute;
window.updateVoronoiPendingUI = updateVoronoiPendingUI;