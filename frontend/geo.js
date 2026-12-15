// geo.js — shared geodesic helpers.
// Extracted from api.js to break the api.js ↔ grid.js cycle.
// Pure math, no imports.
//
// v2.3.11.1: added getCellRowFloat / getCellColFloat / getCellIndexAt
// so map.js (inspector) and grid.js/baseline.js (accessors) share a
// single row/col convention. Documentation only on the convention —
// no behavior change. See the "Grid cell lookup" block below.

export function getDistance(lat1, lon1, lat2, lon2) {
    const R = 6371; const dLat = (lat2 - lat1) * Math.PI / 180; const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat/2) * Math.sin(dLat/2) + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon/2) * Math.sin(dLon/2);
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
}

export function getRoadDistance(path, s1, s2) {
    if (!path || path.length < 2) return getDistance(s1.lat, s1.lon, s2.lat, s2.lon);
    let total = 0; for (let i = 0; i < path.length - 1; i++) { total += getDistance(path[i][0], path[i][1], path[i+1][0], path[i+1][1]); } return total;
}

// Web Mercator Y projection (matches Leaflet's EPSG:3857 coordinate system)
export function getMercatorY(lat) {
    return Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
}

// ─────────────────────────────────────────────────────────────────
// Grid cell lookup
//
// Two row conventions coexist deliberately:
//   data accessors: row = (north − lat) / (north − south) * height  [linear]
//   map inspector:  row = (Y(north) − Y(lat)) / (Y(north) − Y(south)) * height
//   col = (lon − west) / (east − west) * width
//
// The JSON arrays are linear in latitude. The map inspector keeps Mercator so a
// click matches the stretched imageOverlay currently drawn by Leaflet.
//
// `meta` is expected to have: north, south, west, east, width, height.
// Offsets follow the existing convention: pass the grid's offset
// (state.populationGridOffset / state.baselineGridOffset) as `offset`.
//
// History: the arrays are linearly spaced in latitude; earlier indexing
// used Web Mercator to match Leaflet. At Ufa's latitude that shifted the
// 400 m window by up to ~5 population cells (~0.5 km), so the data
// accessors now use the linear row convention. The Mercator row fraction
// remains available for projection diagnostics and the spatial audit.
// ─────────────────────────────────────────────────────────────────

// Mercator row fraction is retained for projection diagnostics and the
// spatial audit. It is NOT the array row convention.
export function getCellRowFloat(lat, meta) {
    const yTop = getMercatorY(meta.north);
    const yBot = getMercatorY(meta.south);
    return (yTop - getMercatorY(lat)) / (yTop - yBot) * meta.height;
}

// The JSON arrays are linearly spaced in latitude, so this is the row
// convention used by every data accessor.
export function getCellRowFloatLinear(lat, meta) {
    return (meta.north - lat) / (meta.north - meta.south) * meta.height;
}

export function getCellColFloat(lon, meta) {
    return (lon - meta.west) / (meta.east - meta.west) * meta.width;
}

export function getCellIndexAt(lat, lon, meta, offset = { x: 0, y: 0 }) {
    const adjLat = lat - (offset.y || 0);
    const adjLon = lon - (offset.x || 0);
    if (adjLat > meta.north || adjLat < meta.south || adjLon < meta.west || adjLon > meta.east) return null;
    const row = Math.floor(getCellRowFloat(adjLat, meta));
    const col = Math.floor(getCellColFloat(adjLon, meta));
    if (row < 0 || row >= meta.height || col < 0 || col >= meta.width) return null;
    return { row, col, idx: row * meta.width + col };
}

export function getCellIndexAtLinear(lat, lon, meta, offset = { x: 0, y: 0 }) {
    const adjLat = lat - (offset.y || 0);
    const adjLon = lon - (offset.x || 0);
    if (adjLat > meta.north || adjLat < meta.south || adjLon < meta.west || adjLon > meta.east) return null;
    const row = Math.floor(getCellRowFloatLinear(adjLat, meta));
    const col = Math.floor(getCellColFloat(adjLon, meta));
    if (row < 0 || row >= meta.height || col < 0 || col >= meta.width) return null;
    return { row, col, idx: row * meta.width + col };
}

/**
 * The data cell that was actually painted under a click.
 *
 * The canvas is drawn in Leaflet's projected space, one output pixel per
 * source column, but rows are resampled through getDataRowForCanvasRow().
 * A click must therefore be resolved through the same canvas pixel first.
 * Using getCellIndexAtLinear() directly is correct for data access, but near a
 * canvas-pixel boundary it can return the neighbouring row instead of the
 * colour the user is looking at.
 */
export function getPaintedCellIndexAt(lat, lon, meta, offset = { x: 0, y: 0 }) {
    const adjLat = lat - (offset.y || 0);
    const adjLon = lon - (offset.x || 0);
    if (adjLat > meta.north || adjLat < meta.south || adjLon < meta.west || adjLon > meta.east) return null;
    const canvasRow = Math.floor(getCellRowFloat(adjLat, meta));
    const col = Math.floor(getCellColFloat(adjLon, meta));
    if (canvasRow < 0 || canvasRow >= meta.height || col < 0 || col >= meta.width) return null;
    const row = Math.min(meta.height - 1, Math.max(0,
        Math.floor(getDataRowForCanvasRow(canvasRow, meta))));
    return { row, col, idx: row * meta.width + col, canvasRow };
}

/**
 * Iterate every grid cell whose centre lies within 400 m of a point.
 *
 * C2: this is the single accessor helper used by the population, effective-
 * population and baseline accessors. The centre cell comes from
 * getCellIndexAtLinear(), matching the linear row convention of the JSON
 * arrays. Row/column bounds are symmetric offsets from that centre, and the
 * 400 m geodesic filter removes corner cells.
 *
 * Returns false when the point is outside the grid or no centre cell exists.
 */
export function forEachCellWithin400m(lat, lon, meta, offset = { x: 0, y: 0 }, callback) {
    const offX = offset.x || 0;
    const offY = offset.y || 0;
    const adjLat = lat - offY;
    const adjLon = lon - offX;
    if (adjLat > meta.north || adjLat < meta.south || adjLon < meta.west || adjLon > meta.east) return false;

    const center = getCellIndexAtLinear(adjLat, adjLon, meta);
    if (!center) return false;

    const latRad = 400 / 111320;
    const lonRad = 400 / (111320 * Math.max(0.1, Math.cos(adjLat * Math.PI / 180)));
    const rowRad = latRad / ((meta.north - meta.south) / meta.height);
    const colRad = lonRad / ((meta.east - meta.west) / meta.width);
    const rowF = getCellRowFloatLinear(adjLat, meta);
    const colF = getCellColFloat(adjLon, meta);

    const minRow = Math.max(0, Math.floor(rowF - rowRad));
    const maxRow = Math.min(meta.height - 1, Math.ceil(rowF + rowRad));
    const minCol = Math.max(0, Math.floor(colF - colRad));
    const maxCol = Math.min(meta.width - 1, Math.ceil(colF + colRad));

    const rowFrom = minRow - center.row;
    const rowTo = maxRow - center.row;
    const colFrom = minCol - center.col;
    const colTo = maxCol - center.col;
    for (let dr = rowFrom; dr <= rowTo; dr++) {
        const r = center.row + dr;
        const pLat = meta.north - (r + 0.5) * ((meta.north - meta.south) / meta.height);
        for (let dc = colFrom; dc <= colTo; dc++) {
            const c = center.col + dc;
            const pLon = meta.west + (c + 0.5) * ((meta.east - meta.west) / meta.width);
            if (getDistance(adjLat, adjLon, pLat, pLon) * 1000 <= 400) {
                callback({ row: r, col: c, idx: r * meta.width + c, lat: pLat, lon: pLon });
            }
        }
    }
    return true;
}
// ─────────────────────────────────────────────────────────────────
// Canvas resampling (drawing a latitude-linear array onto Leaflet)
//
// The JSON arrays are spaced linearly in latitude, but `L.imageOverlay`
// stretches the painted canvas uniformly in PROJECTED space. Painting canvas
// row r from data row r therefore draws every band at the wrong latitude —
// measured at 2.48 baseline cells (~0.5 km) mid-bbox, which is larger than a
// 400 m zone tier.
//
// These two functions convert between the two row spaces. They are inverses of
// each other, and the round trip is asserted in the Tier 1 harness.
//
//   getDataRowForCanvasRow(r)   which data row to paint at canvas row r
//   getCanvasRowForDataRow(r)   which canvas row a data row lands on
// ─────────────────────────────────────────────────────────────────

/** Inverse of getMercatorY. */
export function getLatFromMercatorY(y) {
    return (2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180 / Math.PI;
}

/**
 * Data row whose true latitude matches where canvas row `canvasRow` will be
 * drawn. Returns a fractional row; floor it before use.
 */
export function getDataRowForCanvasRow(canvasRow, meta) {
    const yTop = getMercatorY(meta.north);
    const yBot = getMercatorY(meta.south);
    const frac = (canvasRow + 0.5) / meta.height;
    const lat = getLatFromMercatorY(yTop + frac * (yBot - yTop));
    return getCellRowFloatLinear(lat, meta);
}

/**
 * Canvas row that data row `dataRow` will be drawn on. Fractional; the caller
 * decides how to round. Used by the demand zone painter, whose rectangles are
 * expressed in data rows.
 */
export function getCanvasRowForDataRow(dataRow, meta) {
    const lat = meta.north - (dataRow + 0.5) * ((meta.north - meta.south) / meta.height);
    return getCellRowFloat(lat, meta);
}

/**
 * True area of one grid cell, in km².
 *
 * Cell shape is NOT square in general: the population grid uses uniform
 * degree steps, so at Ufa's latitude its cells are 55 m (E–W) × 95.5 m
 * (N–S). Any /km² display must divide by this, not by an assumed
 * 100 m × 100 m. The E–W extent uses the geodesic metre-per-degree at the
 * grid's centre latitude, which is what the pipelines themselves did when
 * they chose their column counts (baseline: cos-corrected to 200 m; the
 * population grid left uncorrected at 55 m).
 */
export function cellAreaKm2(meta) {
    const dLat = (meta.north - meta.south) / meta.height;
    const dLon = (meta.east - meta.west) / meta.width;
    const centreLat = (meta.north + meta.south) / 2;
    const metresNS = dLat * 111320;
    const metresEW = dLon * 111320 * Math.cos(centreLat * Math.PI / 180);
    return metresNS * metresEW / 1e6;
}
