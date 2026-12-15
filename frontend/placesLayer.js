// placesLayer.js — the destination set, made visible.
//
// The demand model currently chooses a destination among ~3,600 grid cells. Approach (2) proposes
// choosing among the places the network actually serves (~150 of them, one per stop cluster). You
// cannot judge that proposal without seeing the decision set, so this layer paints every cell by the
// place nearest to it: the tiles ARE the alternative, one tile per place, and the boundary between
// two tiles is where the model would stop considering one place and start considering another.
//
// Colour uses the same three meanings as the partner view, so the map keeps one vocabulary:
//   blue   — this place sends its residents out
//   red    — this place draws residents in
//   purple — both, in comparable quantity
// but it is judged on the model's own TRADE, not on raw magnitude: on the real workspace every stop
// has some population and some attraction, so classifying by "has residents / has attraction"
// painted all 119 places the same colour. What does separate them is tours out against tours in,
// the same test the partner view uses per zone. Magnitudes are only the fallback for when the model
// cannot run at all, and the legend says which of the two is on screen.
//
// Lightness varies slightly from place to place so two neighbouring tiles of the same role can be
// told apart; the role is still the colour, and the variation is only a boundary aid.
//
// Pure data functions live here so the harness can check them without Leaflet; the painting,
// markers and legend live in mapLayers.js like every other layer.

import { getDistance } from './geo.js';

export const SKEW_TOLERANCE = 0.15;

export const PLACE_ROLE = Object.freeze({
    both: 'both',
    produces: 'produces',
    attracts: 'attracts',
    neither: 'neither'
});

// Same three hues as desireLines.js PARTNER_HUES, for the same reason and with the same meanings.
export const PLACE_ROLE_RGB = Object.freeze({
    produces: [30, 64, 175],
    attracts: [224, 49, 49],
    both: [123, 45, 142],
    neither: [150, 150, 150]
});

export const PLACE_ROLE_LABEL = Object.freeze({
    produces: 'sends its residents out',
    attracts: 'draws residents in',
    both: 'both, comparable',
    neither: 'no modelled trade'
});

/**
 * Which way a place leans.
 *
 * Preferred input is the model's trade: `out` tours leave it, `inbound` tours arrive at it. The
 * role is decided by the outbound share against a tolerance, so "both" means genuinely comparable
 * rather than merely present.
 *
 * With no trade numbers (the model is not ready, or the build is running before grid load) it falls
 * back to raw magnitude: any residents and any attraction. That fallback is the one the layer
 * warns about in its legend, because on real data it makes almost every place "both".
 */
export function placeRole({ out = null, inbound = null, population = 0, attraction = 0, tolerance = SKEW_TOLERANCE } = {}) {
    const o = Number(out);
    const n = Number(inbound);
    if (out !== null && inbound !== null && Number.isFinite(o) && Number.isFinite(n) && (o + n) > 0) {
        const tol = Number.isFinite(Number(tolerance)) ? Math.abs(Number(tolerance)) : SKEW_TOLERANCE;
        const share = o / (o + n);
        if (share > 0.5 + tol) return PLACE_ROLE.produces;
        if (share < 0.5 - tol) return PLACE_ROLE.attracts;
        return PLACE_ROLE.both;
    }
    const pop = Number(population) || 0;
    const attr = Number(attraction) || 0;
    if (pop > 0 && attr > 0) return PLACE_ROLE.both;
    if (attr > 0) return PLACE_ROLE.attracts;
    if (pop > 0) return PLACE_ROLE.produces;
    return PLACE_ROLE.neither;
}

/**
 * Tours leaving and arriving at each place, from the same matrices the partner view reads: the
 * production-directed tour matrix for the whole day, or the selected window's leg matrix, where
 * inside a window a leg's direction is the traveller's direction.
 * Returns Map(placeId -> { out, inbound }).
 */
export function placeTradeFlows(wiring, periodId = null) {
    const map = new Map();
    if (!wiring?.ready) return map;
    let matrix = wiring.tourMatrix;
    if (periodId && periodId !== 'daily') {
        const period = (wiring.periods || []).find(p => p.id === periodId);
        matrix = period?.matrix;
    }
    if (!matrix) return map;
    for (const from in matrix) {
        const row = matrix[from] || {};
        for (const to in row) {
            const tours = Number(row[to]) || 0;
            if (!(tours > 0)) continue;
            const a = map.get(from) || { out: 0, inbound: 0 };
            a.out += tours;
            map.set(from, a);
            const b = map.get(to) || { out: 0, inbound: 0 };
            b.inbound += tours;
            map.set(to, b);
        }
    }
    return map;
}

/**
 * The tile colour for a place. The role picks the hue; the index picks a small, deterministic
 * lightness offset so that adjacent tiles never melt into one another.
 */
export function placeTileColour(role, index) {
    const base = PLACE_ROLE_RGB[role] || PLACE_ROLE_RGB.neither;
    const offset = (((Number(index) || 0) * 37) % 9) - 4;       // -4 … +4
    const factor = 1 + offset * 0.05;
    return base.map(c => Math.max(0, Math.min(255, Math.round(c * factor))));
}

/**
 * The nearest place to every zone, by centroid distance.
 * Returns Int32Array of place indices, -1 where the zone has no usable centroid or there are no
 * places at all. This is the partition the layer paints; it is also the honest statement of what
 * approach (2) means, because it answers "which place would this cell be choosing?"
 */
export function nearestPlaceIndex(zones, places) {
    const list = Array.isArray(zones) ? zones : [];
    const sites = Array.isArray(places) ? places : [];
    const out = new Int32Array(list.length).fill(-1);
    const usable = [];
    for (let p = 0; p < sites.length; p++) {
        const c = sites[p]?.centroid;
        if (c && Number.isFinite(c.lat) && Number.isFinite(c.lon)) usable.push(p);
    }
    if (!usable.length) return out;
    for (let z = 0; z < list.length; z++) {
        const c = list[z]?.centroid;
        if (!c || !Number.isFinite(c.lat) || !Number.isFinite(c.lon)) continue;
        let best = -1;
        let bestKm = Infinity;
        for (const p of usable) {
            const pc = sites[p].centroid;
            // Equirectangular approximation is enough to decide a nearest neighbour, and it keeps
            // this function free of the browser-facing geo helpers so it can be tested directly.
            const dLat = (c.lat - pc.lat) * 111.32;
            const dLon = (c.lon - pc.lon) * 111.32 * Math.cos((c.lat * Math.PI) / 180);
            const km = dLat * dLat + dLon * dLon;
            if (km < bestKm) { bestKm = km; best = p; }
        }
        out[z] = best;
    }
    return out;
}

/**
 * The partition plus what each place ends up responsible for.
 * Returns { assignment, rows, totals } where rows[i] describes place i.
 */
/**
 * Nearest place per zone, and how far away it is.
 *
 * The distance matters as much as the assignment. A Voronoi partition hands every cell to SOME place
 * however far away it is, so a field 10 km from the nearest stop used to be painted as if it belonged
 * to that stop. The model does not do that: a zone only reaches the places within `maxAccessWalkKm`,
 * and a zone with none is unserved. The painter has to say the same thing, or the map promises service
 * the model does not deliver.
 */
export function nearestPlaceDistance(zones, places) {
    const list = Array.isArray(zones) ? zones : [];
    const sites = Array.isArray(places) ? places : [];
    const index = nearestPlaceIndex(list, sites);
    const km = new Float32Array(list.length);
    for (let z = 0; z < list.length; z++) {
        const p = index[z];
        if (p < 0) { km[z] = Infinity; continue; }
        const c = list[z]?.centroid, pc = sites[p]?.centroid;
        if (!c || !pc) { km[z] = Infinity; continue; }
        km[z] = getDistance(c.lat, c.lon, pc.lat, pc.lon);
    }
    return { index, km };
}

export function buildPlacePartition(zones, places, { maxAccessKm = 1.0 } = {}) {
    const list = Array.isArray(zones) ? zones : [];
    const sites = Array.isArray(places) ? places : [];
    const nearest = nearestPlaceDistance(list, sites);
    const assignment = nearest.index;
    const nearestKm = nearest.km;
    const reach = Number(maxAccessKm) > 0 ? Number(maxAccessKm) : 1.0;
    const rows = sites.map((place, index) => ({
        index,
        id: place?.id ?? `place_${index}`,
        place,
        zones: 0,
        population: 0,
        attraction: 0,
        areaKm2: 0,
        unreachableZones: 0,
        unreachablePopulation: 0,
        unreachableAttraction: 0,
        maxNearestKm: 0
    }));
    let unassignedZones = 0;
    let unassignedPopulation = 0;
    let unassignedAttraction = 0;
    for (let z = 0; z < list.length; z++) {
        const p = assignment[z];
        const zone = list[z];
        if (p < 0) {
            unassignedZones++;
            unassignedPopulation += Number(zone?.population) || 0;
            unassignedAttraction += Number(zone?.attractionMass) || 0;
            continue;
        }
        const row = rows[p];
        row.zones++;
        row.population += Number(zone?.population) || 0;
        row.attraction += Number(zone?.attractionMass) || 0;
        row.areaKm2 += Number(zone?.areaKm2) || 0;
        row.maxNearestKm = Math.max(row.maxNearestKm, nearestKm[z]);
        // Beyond the model's own walking radius this cell belongs to the place on paper only: the
        // model cannot reach it from here, so its residents do not travel and nothing is attracted.
        if (!(nearestKm[z] <= reach)) {
            row.unreachableZones++;
            row.unreachablePopulation += Number(zone?.population) || 0;
            row.unreachableAttraction += Number(zone?.attractionMass) || 0;
        }
    }
    let beyondReach = 0, beyondReachPopulation = 0;
    for (let z = 0; z < list.length; z++) {
        if (!(nearestKm[z] <= reach)) {
            beyondReach++;
            beyondReachPopulation += Number(list[z]?.population) || 0;
        }
    }
    const totals = {
        zones: list.length,
        places: sites.length,
        maxAccessKm: reach,
        beyondReachZones: beyondReach,
        beyondReachPopulation,
        nearestKm,
        assignedZones: list.length - unassignedZones,
        unassignedZones,
        unassignedPopulation,
        unassignedAttraction
    };
    return { assignment, rows, totals };
}

let _partitionCache = { sig: null, value: null };

/**
 * The zone -> place partition, cached by the inputs it actually depends on.
 *
 * This exists so that anything needing a place NAME does not have to wait for the Places layer to
 * paint: the painted-layer cache in mapLayers is empty until that layer is drawn, which is why the
 * partner list fell back to `dz_21_33_3_6_2` while the owner was looking at the partner view. A name
 * is a property of the geometry, not of which layer happens to be on screen.
 */
export function placePartitionFor(zones, places, { maxAccessKm = 1.0 } = {}) {
    const list = Array.isArray(zones) ? zones : (zones?.zones || []);
    const sites = Array.isArray(places) ? places : [];
    const reach = Number(maxAccessKm) > 0 ? Number(maxAccessKm) : 1.0;
    const sig = `${zones?.signature || 'zones'}|${sites.length}|${sites.map(p => p?.id).join(',')}|r${reach}`;
    if (_partitionCache.sig === sig) return _partitionCache.value;
    const value = buildPlacePartition(list, sites, { maxAccessKm: reach });
    _partitionCache = { sig, value };
    return value;
}

/** How many places fall in each role. Used by the legend so the counts cannot drift from the paint. */
export function placeRoleCounts(rows) {
    const counts = { both: 0, produces: 0, attracts: 0, neither: 0 };
    for (const row of (rows || [])) {
        const role = row?.role || placeRole(row || {});
        counts[role] = (counts[role] || 0) + 1;
    }
    return counts;
}

const fmt = (v) => Math.round(Number(v) || 0).toLocaleString();

/** Popup body for one place: who it is, what it trades, and what it would be responsible for. */
export function placePopupHtml({ name, key = '', stopCount, stopNames = [], population, attraction, role, row, totals, out = null, inbound = null, reachNote = '' } = {}) {
    const roleName = PLACE_ROLE_LABEL[role] || 'unknown';
    const colour = PLACE_ROLE_RGB[role] || PLACE_ROLE_RGB.neither;
    const stops = stopNames.length
        ? `<div style="font-size:10px;color:#6c757d;margin-top:2px;">${stopNames.slice(0, 6).map(s => escapeText(s)).join(' · ')}${stopNames.length > 6 ? ' …' : ''}</div>`
        : '';
    const served = totals?.zones
        ? `<div style="font-size:10px;color:#6c757d;margin-top:3px;">one of ${fmt(totals.places)} places serving ${fmt(totals.assignedZones)} demand cells</div>`
        : '';
    const trade = (out !== null || inbound !== null)
        ? `<div style="font-size:11px;margin-top:3px;"><b>Modelled trade:</b> ${fmt(out)} tours out · ${fmt(inbound)} in</div>`
        : '';
    return `<div style="font-size:13px;min-width:220px;">
        <b>${escapeText(name || 'Place')}</b>${key ? ` <button class="mini-btn place-popup-rename" data-place-key="${escapeText(key)}"
            title="Rename this place - the same renamePlace() the Places tab uses">&#9998;</button>` : ''}
        <div style="display:flex;align-items:center;gap:6px;margin-top:3px;">
            <span style="display:inline-block;width:12px;height:10px;background:rgb(${colour[0]},${colour[1]},${colour[2]});border:1px solid rgba(0,0,0,.25);"></span>
            <span style="font-size:11px;">${roleName}</span>
        </div>
        ${trade}
        <div style="font-size:11px;margin-top:4px;">
            ${fmt(population)} residents · ${fmt(attraction)} attraction<br>
            ${fmt(stopCount)} stop${Number(stopCount) === 1 ? '' : 's'}${stops}
        </div>
        <div style="margin-top:6px;padding-top:5px;border-top:1px solid #e9ecef;font-size:11px;">
            <b>Nearest place to</b><br>
            ${fmt(row?.zones)} cell${Number(row?.zones) === 1 ? '' : 's'} · ${fmt(row?.population)} residents<br>
            ${fmt(row?.attraction)} attraction · ${Number(row?.areaKm2 || 0).toFixed(1)} km²
        </div>
        ${reachNote || ''}
        ${served}
        <div style="font-size:9px;color:#8a8f94;margin-top:4px;">the demand model currently picks among grid cells, not places</div>
    </div>`;
}

function escapeText(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}
