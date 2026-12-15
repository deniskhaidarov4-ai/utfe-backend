// grid.js — population grid loader + accessor.
// Data arrays are linearly spaced in latitude; the accessor uses the shared
// linear 400 m ring helper from geo.js.
import { state } from './state.js';
import { forEachCellWithin400m } from './geo.js';

export let populationGrid = null;
let _populationGridPromise = null;
let _populationGridFailed = false;
let _populationGridError = null;

export function loadPopulationGrid() {
    if (_populationGridPromise) return _populationGridPromise;
    _populationGridPromise = (async () => {
        try {
            const resp = await fetch('ufa_population.json');
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const json = await resp.json();
            if (!json.meta || !json.data || !Array.isArray(json.data)) throw new Error("Malformed population JSON");
            const { north, south, west, east, width, height } = json.meta;
            if ([north, south, west, east, width, height].some(v => typeof v !== 'number')) throw new Error("Malformed meta block");
            if (json.data.length !== width * height) throw new Error(`data length ${json.data.length} != width*height ${width * height}`);
            populationGrid = json;
            window.populationGrid = json;
            console.log(`Population grid loaded: ${width}×${height}, ${json.data.length} pixels.`);
            return json;
        } catch (e) {
            _populationGridFailed = true;
            _populationGridError = e.message || String(e);
            throw e;
        }
    })();
    return _populationGridPromise;
}

export function isPopulationGridLoaded() { return populationGrid !== null; }
export function isPopulationGridFailed() { return _populationGridFailed; }
export function getPopulationGridError() { return _populationGridError; }

// Row indexing convention: linear latitude, matching the JSON array layout.
// The Mercator row is retained only for map projection/audit. The 400 m
// geodesic filter removes corner cells.
export function getRawJSONPopulation(lat, lon) {
    if (!populationGrid) return null;
    const { meta, data } = populationGrid;
    const offset = { x: state.populationGridOffset?.x || 0, y: state.populationGridOffset?.y || 0 };
    let total = 0;
    const found = forEachCellWithin400m(lat, lon, meta, offset, ({ idx }) => {
        const v = data[idx];
        if (typeof v === 'number' && v > 0) total += v;
    });
    return found ? Math.floor(total) : null;
}