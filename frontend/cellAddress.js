// cellAddress.js — the key that names a place, in the model's own addressing.
//
// A per-place timing override has to be looked up by the model later (2.4.2), so the key must
// be EXACTLY the cell the model already uses — the 200 m baseline grid, north-based rows, with
// the workspace's grid offset applied.
//
// This is a pure function of (latitude, longitude, grid meta, offset). It exists as its own
// module for one reason: if the editor computes a key one way and the model computes it
// another, overrides are accepted by the editor and then silently never found. That failure is
// invisible in every test that does not compare the two, so there is one formula and Tier 1
// pins it against getCellIndexAtLinear, which is what the demand code uses.
//
// Key format: "row,col" — two integers separated by a comma, north-based row first.

import { getCellRowFloatLinear, getCellColFloat } from './geo.js';

export const CELL_KEY_SEPARATOR = ',';

// Returns null when the point is outside the grid, rather than a key that can never match.
// A place outside the grid has no POI cell, so an override there would be meaningless.
export function baselineCellKey(lat, lon, meta, offset = { x: 0, y: 0 }) {
    if (!meta) return null;
    const adjLat = Number(lat) - (offset.y || 0);
    const adjLon = Number(lon) - (offset.x || 0);
    if (!Number.isFinite(adjLat) || !Number.isFinite(adjLon)) return null;
    if (adjLat > meta.north || adjLat < meta.south) return null;
    if (adjLon < meta.west || adjLon > meta.east) return null;
    const row = Math.floor(getCellRowFloatLinear(adjLat, meta));
    const col = Math.floor(getCellColFloat(adjLon, meta));
    if (row < 0 || row >= meta.height || col < 0 || col >= meta.width) return null;
    return `${row}${CELL_KEY_SEPARATOR}${col}`;
}

export function parseCellKey(key) {
    const parts = String(key == null ? '' : key).split(CELL_KEY_SEPARATOR);
    if (parts.length !== 2) return null;
    const row = Number(parts[0]);
    const col = Number(parts[1]);
    if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || col < 0) return null;
    return { row, col };
}

// Centre of a cell, for a map preview or a "which cell is this?" hint.
export function cellCentre(cellKey, meta, offset = { x: 0, y: 0 }) {
    const cell = parseCellKey(cellKey);
    if (!cell || !meta) return null;
    const lat = meta.north - (cell.row + 0.5) * ((meta.north - meta.south) / meta.height) + (offset.y || 0);
    const lon = meta.west + (cell.col + 0.5) * ((meta.east - meta.west) / meta.width) + (offset.x || 0);
    return { lat, lon };
}
