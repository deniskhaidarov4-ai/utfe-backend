// animationLayer.js — the ONE canvas layer the vehicles are drawn on.
//
// The animation is a scrubber that sweeps a day and moves every vehicle of every route. That is a
// different problem from the static bus preview (busLayer.js): hundreds of dots redrawn per frame,
// where a Leaflet marker per vehicle would allocate a DOM node, a pane and a transform per vehicle
// per frame. So this layer draws CIRCLES ON A CANVAS and never creates a marker, never creates a
// `divIcon`, and never touches `document` — the caller owns the canvas, this module only paints it.
//
// WHY A LAYER AND NOT A LEAFLET VECTOR PER VEHICLE. The 2.4.7 shell may host this on a plain canvas
// over the map or inside a Leaflet canvas renderer; either way the contract is the same, and it is
// the contract that makes the layer testable without a browser: give it a 2D context and projected
// points, get pixels. `vehiclePositions.js` decides WHERE a vehicle is; nothing is computed here, so
// a drawn dot cannot disagree with the timetable.
//
// A CAP, NOT A CULL. A day at 2,400 stops can put more vehicles on screen than a frame can afford,
// and the honest failure is to draw fewer VEHICLES — never to drop stops, never to coarsen the
// route, and never to quietly skip a whole route. Two passes, both reported:
//
//   1. overlap thinning — vehicles whose dots would land within `thinPx` of one already drawn are
//      skipped, because a dot hidden under a dot adds pixels and no information;
//   2. a hard cap — what is left is strided down to at most `cap` dots, evenly across the input, so
//      the picture keeps its shape instead of losing its tail.
//
// The stats say exactly how many were asked for, filtered out, thinned, capped and drawn, so the
// panel can print "showing 420 of 1,180 vehicles" rather than pretending 420 is the fleet. Thinning
// therefore reduces certainty on screen and says so; it is not a silent trade.
//
// COLOUR: a moving vehicle is filled, a vehicle standing at a stop is drawn hollow. Load levels are
// 2.4.3/2.4.4's question (demandLevels.js, busStyle.js) and are deliberately NOT touched here — a
// green dot would read as "there is room" on a map where load is not modelled yet.

export const DEFAULT_VEHICLE_CAP = 600;
// Two dots closer than this on screen are the same dot: at the default radius a vehicle is about 4 px
// across, so 5 px is where one dot starts to hide another. Below that, thinning would merge vehicles
// a planner can still tell apart.
export const DEFAULT_THIN_PX = 5;
const TAU = Math.PI * 2;

export const VEHICLE_COLOURS = {
    moving: '#0d6efd',
    dwelling: '#ffffff',
    ring: '#ffffff',
    dwellingRing: '#0d6efd'
};

// Screen radius by zoom. Sized to be visible among the stop glyphs without turning the map into a
// field of blobs: 4 px at city zoom, 8 px when the planner is close enough to count them.
export function radiusForZoom(zoom) {
    const z = Number.isFinite(Number(zoom)) ? Number(zoom) : 12;
    return Math.max(2.5, Math.min(8, 3 + (z - 12) * 0.6));
}

function asSet(value) {
    if (value == null) return null;
    if (value instanceof Set) return value;
    return new Set(Array.isArray(value) ? value : [value]);
}

// The filter, resolved once per frame rather than once per vehicle.
//
//   filter as a function   (position, index) -> truthy to draw
//   filter as an object    { routes, corridors, phases, bbox, minZoom, maxZoom }
//                          routes/labels   match position.label or position.routeKey
//                          corridors       match position.corridor ("corridor" is the shell's name
//                                          for a group of routes shown together)
//                          bbox            { minLon, minLat, maxLon, maxLat } — a viewport clip, so a
//                                          panned-away route costs nothing
//   absent                 every vehicle, which is what the day sweep wants
export function resolveFilter(filter, zoom) {
    if (typeof filter === 'function') return { test: filter, visibleAtZoom: () => true };
    if (!filter || typeof filter !== 'object') return { test: () => true, visibleAtZoom: () => true };

    const routes = asSet(filter.routes != null ? filter.routes : filter.labels);
    const corridors = asSet(filter.corridors);
    const phases = asSet(filter.phases);
    const bbox = filter.bbox && typeof filter.bbox === 'object' ? filter.bbox : null;
    const minZoom = Number.isFinite(Number(filter.minZoom)) ? Number(filter.minZoom) : null;
    const maxZoom = Number.isFinite(Number(filter.maxZoom)) ? Number(filter.maxZoom) : null;

    return {
        visibleAtZoom(current) {
            if (minZoom != null && current < minZoom) return false;
            if (maxZoom != null && current > maxZoom) return false;
            return true;
        },
        test(position) {
            if (!position) return false;
            if (routes) {
                const label = position.label != null ? position.label : position.routeKey;
                if (!routes.has(label)) return false;
            }
            if (corridors) {
                const corridor = position.corridor != null ? position.corridor : position.label;
                if (!corridors.has(corridor)) return false;
            }
            if (phases && !phases.has(position.phase)) return false;
            if (bbox) {
                const lon = Number(position.lon);
                const lat = Number(position.lat);
                if (!Number.isFinite(lon) || !Number.isFinite(lat)) return false;
                if (lon < bbox.minLon || lon > bbox.maxLon || lat < bbox.minLat || lat > bbox.maxLat) return false;
            }
            return true;
        }
    };
}

function projectPoint(project, position) {
    if (typeof project === 'function') {
        const projected = project(position);
        if (Array.isArray(projected)) {
            const x = Number(projected[0]);
            const y = Number(projected[1]);
            return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
        }
        if (projected) {
            const x = Number(projected.x);
            const y = Number(projected.y);
            return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
        }
        return null;
    }
    // No projector: the position must already carry screen coords (the shell may project once for
    // the whole frame, which is cheaper than a callback per vehicle).
    const x = Number(position.x);
    const y = Number(position.y);
    return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

// Decide WHAT to draw, without drawing it. Exported because the decision (filter, thin, cap) is the
// part that has to be provable, and a canvas is not needed to prove it.
//
// Returns { drawn: [{ position, x, y }], stats }.
export function chooseVehicles(positions, options = {}) {
    const zoom = Number.isFinite(Number(options.zoom)) ? Number(options.zoom) : 12;
    const cap = Math.max(0, Math.floor(Number.isFinite(Number(options.cap)) ? Number(options.cap) : DEFAULT_VEHICLE_CAP));
    // 0 disables overlap thinning (the cap still applies), which is what a measurement of raw
    // circle cost needs.
    const thinPx = Number.isFinite(Number(options.thinPx)) ? Math.max(0, Number(options.thinPx)) : DEFAULT_THIN_PX;
    const project = typeof options.project === 'function' ? options.project : null;
    const filter = resolveFilter(options.filter, zoom);
    const list = Array.isArray(positions) ? positions : [];

    const stats = {
        candidates: list.length,
        filtered: 0,
        unprojectable: 0,
        thinned: 0,
        capped: 0,
        drawn: 0,
        zoom,
        cap,
        // Stops are never drawn by this layer, so the count is always zero. It is reported rather
        // than merely absent so a caller cannot mistake "no stops in the stats" for "not measured".
        stopsDrawn: 0
    };

    if (!filter.visibleAtZoom(zoom)) {
        stats.filtered = list.length;
        return { drawn: [], stats };
    }

    const kept = [];
    if (cap === 0) {
        stats.capped = list.length;
        return { drawn: [], stats };
    }

    // Overlap thinning, in pixel space. Buckets are keyed by the cell a dot falls in, so the first
    // vehicle to reach a cell wins: deterministic for a given input order, and it keeps the vehicles
    // at the edges of a cluster visible instead of collapsing the cluster to its centre.
    const cells = thinPx > 0 ? new Set() : null;
    for (let i = 0; i < list.length; i++) {
        const position = list[i];
        if (!filter.test(position, i)) { stats.filtered++; continue; }
        const point = projectPoint(project, position);
        if (!point) { stats.unprojectable++; continue; }
        if (cells) {
            const cell = `${Math.floor(point.x / thinPx)}:${Math.floor(point.y / thinPx)}`;
            if (cells.has(cell)) { stats.thinned++; continue; }
            cells.add(cell);
        }
        kept.push({ position, x: point.x, y: point.y });
    }

    let out = kept;
    if (kept.length > cap) {
        // Even stride: every k-th vehicle, so the remaining dots span the whole set instead of
        // stopping at the cap and leaving half the day's routes empty.
        const stride = kept.length / cap;
        out = [];
        for (let k = 0; k < cap; k++) out.push(kept[Math.floor(k * stride)]);
        stats.capped = kept.length - out.length;
    }
    stats.drawn = out.length;
    return { drawn: out, stats };
}

// Draw the vehicles. One call, one layer, one canvas context; the caller clears and composes.
//
//   drawVehicles(ctx, positions, { zoom, filter, cap, project, thinPx, style })
//
// `ctx`       a CanvasRenderingContext2D (anything with save/restore/beginPath/arc/fill/stroke/…)
// `positions` what vehiclePositions.positionsAt() returned, optionally with `x`/`y` or `label`/
//             `corridor` added by the shell
// `project`   (position) -> { x, y } | [x, y] in CSS pixels. Omit when positions carry x/y.
// `style`     { radius, fill, stroke, dwellingFill, dwellingRing, alpha } overrides
//
// Returns the stats object, so the panel can report how many of the vehicles actually reached the
// screen. Nothing is created in the DOM and no Leaflet marker exists anywhere in this path.
export function drawVehicles(ctx, positions, options = {}) {
    if (!ctx || typeof ctx.beginPath !== 'function') {
        return chooseVehicles([], options).stats;
    }
    const { drawn, stats } = chooseVehicles(positions, options);
    const style = options.style && typeof options.style === 'object' ? options.style : {};
    const radius = Number.isFinite(Number(style.radius)) ? Number(style.radius) : radiusForZoom(options.zoom);
    const fill = style.fill || VEHICLE_COLOURS.moving;
    const stroke = style.stroke || VEHICLE_COLOURS.ring;
    const dwellingFill = style.dwellingFill || VEHICLE_COLOURS.dwelling;
    const dwellingRing = style.dwellingRing || VEHICLE_COLOURS.dwellingRing;
    const alpha = Number.isFinite(Number(style.alpha)) ? Math.max(0, Math.min(1, Number(style.alpha))) : 1;
    // A standing vehicle is drawn a little smaller, so "at a stop" reads at a glance without a
    // second shape or an icon.
    const dwellingScale = Number.isFinite(Number(style.dwellingScale)) ? Number(style.dwellingScale) : 0.8;

    const canSave = typeof ctx.save === 'function';
    if (canSave) ctx.save();
    try {
        if ('globalAlpha' in ctx || canSave) ctx.globalAlpha = alpha;
        if ('lineWidth' in ctx) ctx.lineWidth = 1.5;
        for (const item of drawn) {
            const dwelling = item.position.phase === 'dwelling';
            const r = dwelling ? Math.max(1.5, radius * dwellingScale) : radius;
            ctx.beginPath();
            ctx.arc(item.x, item.y, r, 0, TAU);
            if ('fillStyle' in ctx) ctx.fillStyle = dwelling ? dwellingFill : fill;
            if (typeof ctx.fill === 'function') ctx.fill();
            if ('strokeStyle' in ctx) ctx.strokeStyle = dwelling ? dwellingRing : stroke;
            if (typeof ctx.stroke === 'function') ctx.stroke();
        }
    } finally {
        if (canSave) ctx.restore();
    }
    return stats;
}

// Just the count, for a caller that wants to know whether the frame changed before painting it.
export function vehicleCount(positions, options = {}) {
    return chooseVehicles(positions, options).stats.drawn;
}
