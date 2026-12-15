// placeCells.js — "which model cell is this stop in?", for the editors.
//
// The per-place timing editor lets a planner pick a named place (usually a stop) instead of a
// grid coordinate. That only works if the stack can answer, for that place, the exact cell key
// the demand model will look up in 2.4.2. So this module is the single bridge between
// "the university stop" and "row 412, col 733".
//
// It is a thin wrapper: the formula itself lives in cellAddress.js (pure, Tier 1 tested), and
// the grid metadata comes from the loaded baseline grid. Nothing here invents addressing.

import { state } from './state.js';
import { baselineGrid } from './baseline.js';
import { baselineCellKey } from './cellAddress.js';

// The grid metadata places are addressed with: normally the loaded baseline grid. The override
// exists so a test can place stops on a known grid without loading six million numbers first —
// the app never sets it, so production always reads the real thing.
let _metaOverride = null;

export function overrideBaselineGridMeta(meta) {
    _metaOverride = meta || null;
}

export function baselineGridMeta() {
    if (_metaOverride) return _metaOverride;
    return (baselineGrid && baselineGrid.meta) ? baselineGrid.meta : null;
}

export function gridOffsets() {
    const o = state.baselineGridOffset || {};
    return { x: o.x || 0, y: o.y || 0 };
}

// Null when the grid is not loaded yet or the point falls outside it — both are real answers,
// and neither should become a key that can never match anything.
export function cellKeyAt(lat, lon) {
    return baselineCellKey(lat, lon, baselineGridMeta(), gridOffsets());
}

export function cellKeyForStop(stopId) {
    const stop = state.stopDatabase && state.stopDatabase[stopId];
    if (!stop) return null;
    return cellKeyAt(stop.lat, stop.lon);
}

// Stops grouped by the cell they land in. Two stops in one 200 m cell are, as far as the
// timing model is concerned, the same place — and the editor must say so rather than show two
// rows that silently overwrite each other.
export function stopsByCell() {
    const byCell = new Map();
    for (const stopId of Object.keys(state.stopDatabase || {})) {
        const key = cellKeyForStop(stopId);
        if (!key) continue;
        if (!byCell.has(key)) byCell.set(key, []);
        byCell.get(key).push(stopId);
    }
    return byCell;
}

// A human label for a cell: the stops in it, or the coordinate if no stop lands there.
export function cellLabel(cellKey) {
    const byCell = stopsByCell();
    const stops = byCell.get(cellKey) || [];
    if (!stops.length) return `cell ${cellKey}`;
    const names = stops.slice(0, 3).map(id => (state.stopDatabase[id] && state.stopDatabase[id].name) || id);
    return names.join(', ') + (stops.length > 3 ? ` +${stops.length - 3}` : '');
}
