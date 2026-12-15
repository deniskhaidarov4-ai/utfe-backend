// geometry.js — v2.3.3.2: Voronoi-exclusive population with rounding.
// Full recompute only (localization deferred if needed).
// Uses d3-delaunay for triangulation + nearest-point lookup.
// Lon is scaled by cos(meanLat) before triangulation so Voronoi cells
// are metrically correct (equal lat/lon degrees ≠ equal distance).

let _Delaunay = null;

async function getDelaunay() {
    if (_Delaunay) return _Delaunay;
    try {
        const mod = await import('https://cdn.jsdelivr.net/npm/d3-delaunay@6/+esm');
        _Delaunay = mod.Delaunay;
    } catch (e) {
        console.error("d3-delaunay failed to load:", e);
        _Delaunay = null;
        throw e;
    }
    return _Delaunay;
}

export async function computeVoronoiExclusiveAsync(stops, grid, offset, onProgress, isCancelled) {
    if (!stops || stops.length === 0) return {};
    if (!grid || !grid.data) return {};

    const { meta, data } = grid;
    const { north, south, west, east, width, height } = meta;

    // Single-stop fast path: allocate all pixels to it
    if (stops.length === 1) {
        let total = 0;
        for (let i = 0; i < data.length; i++) {
            const v = data[i];
            if (typeof v === 'number' && v > 0) total += v;
        }
        return { [stops[0].id]: Math.round(total) };
    }

    const Delaunay = await getDelaunay();
    if (!Delaunay) return {};

    const meanLat = stops.reduce((acc, s) => acc + s.lat, 0) / stops.length;
    const cosLat = Math.cos(meanLat * Math.PI / 180);

    const points = stops.map(s => [s.lon * cosLat, s.lat]);
    const delaunay = Delaunay.from(points);

    const offX = offset?.x || 0;
    const offY = offset?.y || 0;
    const dx = (east - west) / width;
    const dy = (north - south) / height;

    const totals = new Array(stops.length).fill(0);
    const BATCH_ROWS = 100;

    for (let r = 0; r < height; r += BATCH_ROWS) {
        const endR = Math.min(r + BATCH_ROWS, height);
        for (let rr = r; rr < endR; rr++) {
            const gridLat = north - (rr + 0.5) * dy;
            const realLat = gridLat + offY;
            const rowStart = rr * width;
            for (let c = 0; c < width; c++) {
                const val = data[rowStart + c];
                if (typeof val !== 'number' || val <= 0) continue;
                const gridLon = west + (c + 0.5) * dx;
                const realLon = gridLon + offX;
                const idx = delaunay.find(realLon * cosLat, realLat);
                totals[idx] += val;
            }
        }
        if (onProgress) onProgress(endR, height);
        if (isCancelled && isCancelled()) return null;
        // Yield to event loop so UI stays responsive
        await new Promise(resolve => setTimeout(resolve, 0));
    }

    const result = {};
    for (let i = 0; i < stops.length; i++) {
        result[stops[i].id] = Math.round(totals[i]);
    }
    return result;
}