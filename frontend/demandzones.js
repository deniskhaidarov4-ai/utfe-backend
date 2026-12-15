// demandzones.js — derived demand geography for the v2 demand model.
//
// This module is deliberately read-only: it derives a non-overlapping block
// layer from the existing 200 m baseline grid and the effective-population
// grid, and never writes to `state` or to the persisted workspace.
//
// Design: DEMAND_MODEL.md §3.
//
// Tiers (all nested on the 200 m base grid):
//   tier 0 = 3.2 km parent, tier 1 = 1.6 km, tier 2 = 800 m, tier 3 = 400 m.
// The first implementation picks one tier per 3.2 km parent from population
// and raw-POI density quantiles, then tiles that parent uniformly. This
// keeps zones non-overlapping and route changes cannot move them. Raw POI
// counts (not weighted attraction mass) are used for geometry, so changing
// model weights cannot move the zone layer.

import { state, POI_CATEGORIES, ghostScaleSignature } from './state.js';
import { populationGrid } from './grid.js';
import { baselineGrid, effectivePopGrid, rawPoiGrid, attractionPoiGrid } from './baseline.js';
import { getCellRowFloatLinear } from './geo.js';

// 2: latitude -> baseline row is now linear, not Mercator. Zones moved
// north by ~2.5 baseline cells; the bump invalidates zone caches built the
// old way.
export const DEMAND_ZONE_VERSION = 2;

export const ZONE_TIERS = [
    { tier: 0, sizeM: 3200, cells: 16 },
    { tier: 1, sizeM: 1600, cells: 8 },
    { tier: 2, sizeM: 800, cells: 4 },
    { tier: 3, sizeM: 400, cells: 2 }
];

const PARENT_CELLS = 16;
const BASE_CELL_KM2 = 0.04; // 200 m × 200 m
const TARGET_MIN = 2000;
const TARGET_MAX = 4000;

let _cache = { sig: null, result: null };

/**
 * Baseline array row for a true latitude, honouring the workspace offset.
 *
 * Exported as a single source of truth: this conversion was previously inline
 * and went through Web Mercator while every other accessor uses linear
 * latitude, which pushed every demand zone ~2.5 baseline cells (~500 m) south.
 * Tier 1 asserts it agrees with getCellIndexAtLinear().
 */
export function baselineRowForLatitude(trueLat, meta, offsetY = 0) {
    return Math.floor(getCellRowFloatLinear(trueLat - offsetY, meta));
}

// v6: the scale part of the signature is now all eight divisors (was one scalar).
// DEMAND_ZONE_VERSION is deliberately NOT bumped: with eight equal divisors the
// zone output is bit-identical to v5, and the signature format change below already
// guarantees a stale zone cache cannot be reused after a per-category edit.
function zoneSignature() {
    const po = state.populationGridOffset || { x: 0, y: 0 };
    const bo = state.baselineGridOffset || { x: 0, y: 0 };
    const w = state.weights || {};
    const weightParts = POI_CATEGORIES.map(cat => `${cat}=${w[cat] ?? 0}`).join(',');
    return `v${DEMAND_ZONE_VERSION}`
        + `|gv=${state.gridsVersion || 0}`
        + `|po=${po.x},${po.y}|bo=${bo.x},${bo.y}`
        + `|gps=${ghostScaleSignature(state.ghostPopScale)}`
        + `|w=${weightParts}`;
}

function quantile(sorted, q) {
    if (!sorted.length) return 0;
    const pos = Math.max(0, Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1))));
    return sorted[pos];
}

function densityThresholds(values, shift) {
    const sorted = values.slice().sort((a, b) => a - b);
    if (!sorted.length) return [0, 0, 0];
    const a = Math.max(0.01, Math.min(0.99, 0.25 + shift));
    const b = Math.max(a, Math.min(0.995, 0.50 + shift));
    const c = Math.max(b, Math.min(0.999, 0.75 + shift));
    return [quantile(sorted, a), quantile(sorted, b), quantile(sorted, c)];
}

function tierForDensity(density, thresholds) {
    if (!(density > 0)) return -1;
    if (density >= thresholds[2]) return 3;
    if (density >= thresholds[1]) return 2;
    if (density >= thresholds[0]) return 1;
    return 0;
}

// Aggregate the population-resolution effective grid into the 200 m baseline
// grid. This mirrors baseline.js's Mercator/offset mapping, but in reverse:
// population cell centre -> baseline cell.
function aggregateBaseGrids() {
    if (!populationGrid || !baselineGrid || !effectivePopGrid || !rawPoiGrid || !attractionPoiGrid) return null;

    const mp = populationGrid.meta;
    const mb = baselineGrid.meta;
    const Wp = mp.width, Hp = mp.height;
    const Wb = mb.width, Hb = mb.height;

    if (effectivePopGrid.length !== Wp * Hp) return null;

    const popB = new Float64Array(Wb * Hb);
    const poiB = new Float64Array(Wb * Hb);
    const attrB = new Float64Array(Wb * Hb);

    const popOffX = state.populationGridOffset?.x || 0;
    const popOffY = state.populationGridOffset?.y || 0;
    const baseOffX = state.baselineGridOffset?.x || 0;
    const baseOffY = state.baselineGridOffset?.y || 0;

    const dLatP = (mp.north - mp.south) / Hp;
    const dLonP = (mp.east - mp.west) / Wp;

    // Precompute mappings: Hp + Wp entries instead of 5.6M lookups.
    //
    // Latitude -> baseline row is LINEAR, matching every other accessor. This
    // block used to convert through Web Mercator, and demandzones.js was the
    // last place that did: the arrays are linear in latitude, so the Mercator
    // conversion moved every zone about 2.5 baseline cells (~500 m) south of
    // where it belonged. Painting was fixed separately; content has to match.
    const rowMap = new Int32Array(Hp);
    const colMap = new Int32Array(Wp);
    for (let r = 0; r < Hp; r++) {
        const trueLat = (mp.north - (r + 0.5) * dLatP) + popOffY;
        rowMap[r] = baselineRowForLatitude(trueLat, mb, baseOffY);
    }
    for (let c = 0; c < Wp; c++) {
        const trueLon = (mp.west + (c + 0.5) * dLonP) + popOffX;
        colMap[c] = Math.floor((trueLon - (mb.west + baseOffX)) / (mb.east - mb.west) * Wb);
    }

    for (let r = 0; r < Hp; r++) {
        const rowFromNorthB = rowMap[r];
        if (rowFromNorthB < 0 || rowFromNorthB >= Hb) continue;
        // popB is north-row, same convention as buildZones and rawPoiGrid.
        // (actualRowB = Hb - 1 - rowFromNorthB is only for reading
        // baselineGrid.data, which is stored south-row.)
        const baseRow = rowFromNorthB * Wb;
        const popRow = r * Wp;
        for (let c = 0; c < Wp; c++) {
            const eff = effectivePopGrid[popRow + c];
            if (!(eff > 0)) continue;
            const colB = colMap[c];
            if (colB < 0 || colB >= Wb) continue;
            popB[baseRow + colB] += eff;
        }
    }

    // rawPoiGrid and attractionPoiGrid are already in north-row, 200 m order.
    for (let idx = 0; idx < Wb * Hb; idx++) {
        let rawSum = 0;
        let attractionSum = 0;
        const off = idx * 8;
        for (let k = 0; k < 8; k++) {
            rawSum += rawPoiGrid[off + k] || 0;
            attractionSum += attractionPoiGrid[off + k] || 0;
        }
        poiB[idx] = rawSum;
        attrB[idx] = attractionSum;
    }

    return { mp, mb, Wp, Hp, Wb, Hb, popB, poiB, attrB };
}

function buildParentStats(stats) {
    const { Wb, Hb, popB, poiB, attrB } = stats;
    const parentRows = Math.ceil(Hb / PARENT_CELLS);
    const parentCols = Math.ceil(Wb / PARENT_CELLS);
    const n = parentRows * parentCols;
    const pop = new Float64Array(n);
    const poi = new Float64Array(n);
    const attr = new Float64Array(n);
    const area = new Float64Array(n);

    for (let r = 0; r < Hb; r++) {
        const pr = Math.floor(r / PARENT_CELLS);
        for (let c = 0; c < Wb; c++) {
            const pc = Math.floor(c / PARENT_CELLS);
            const p = pr * parentCols + pc;
            const idx = r * Wb + c;
            pop[p] += popB[idx];
            poi[p] += poiB[idx];
            attr[p] += attrB[idx];
        }
    }
    for (let pr = 0; pr < parentRows; pr++) {
        const r0 = pr * PARENT_CELLS;
        const r1 = Math.min(r0 + PARENT_CELLS, Hb);
        for (let pc = 0; pc < parentCols; pc++) {
            const c0 = pc * PARENT_CELLS;
            const c1 = Math.min(c0 + PARENT_CELLS, Wb);
            area[pr * parentCols + pc] = (r1 - r0) * (c1 - c0) * BASE_CELL_KM2;
        }
    }

    return { parentRows, parentCols, pop, poi, attr, area };
}

function smoothTiers(tiers, parentRows, parentCols) {
    // Refine coarse neighbours only: a fine parent can force its neighbours
    // up, never the reverse. Stops after 10 passes, which is enough for four
    // tiers and a 3.2 km parent lattice.
    for (let pass = 0; pass < 10; pass++) {
        const next = tiers.slice();
        let changed = false;
        for (let pr = 0; pr < parentRows; pr++) {
            for (let pc = 0; pc < parentCols; pc++) {
                let maxNeighbour = -1;
                for (let dr = -1; dr <= 1; dr++) {
                    const rr = pr + dr;
                    if (rr < 0 || rr >= parentRows) continue;
                    for (let dc = -1; dc <= 1; dc++) {
                        if (dr === 0 && dc === 0) continue;
                        const cc = pc + dc;
                        if (cc < 0 || cc >= parentCols) continue;
                        const v = tiers[rr * parentCols + cc];
                        if (v > maxNeighbour) maxNeighbour = v;
                    }
                }
                const want = Math.max(0, maxNeighbour - 1);
                const idx = pr * parentCols + pc;
                if (next[idx] < want) {
                    next[idx] = want;
                    changed = true;
                }
            }
        }
        tiers.set(next);
        if (!changed) break;
    }
}

function buildZones(tiers, stats, parents) {
    const { mb, Wb, Hb, popB, poiB, attrB } = stats;
    const { parentRows, parentCols } = parents;
    const zones = [];
    const tierCounts = [0, 0, 0, 0];
    let controlPopulation = 0;
    let totalAreaKm2 = 0;
    let totalPoiCount = 0;
    let totalAttractionMass = 0;

    const dLatB = (mb.north - mb.south) / Hb;
    const dLonB = (mb.east - mb.west) / Wb;

    for (let pr = 0; pr < parentRows; pr++) {
        for (let pc = 0; pc < parentCols; pc++) {
            const tier = tiers[pr * parentCols + pc];
            const cells = 1 << tier;
            const step = PARENT_CELLS / cells;

            for (let sr = 0; sr < cells; sr++) {
                const r0 = pr * PARENT_CELLS + sr * step;
                const r1 = Math.min(r0 + step, Hb);
                for (let sc = 0; sc < cells; sc++) {
                    const c0 = pc * PARENT_CELLS + sc * step;
                    const c1 = Math.min(c0 + step, Wb);

                    let population = 0;
                    let poiCount = 0;
                    let attractionMass = 0;
                    let wsum = 0;
                    let latSum = 0;
                    let lonSum = 0;

                    for (let r = r0; r < r1; r++) {
                        const idxRow = r * Wb;
                        const lat = mb.north - (r + 0.5) * dLatB;
                        for (let c = c0; c < c1; c++) {
                            const idx = idxRow + c;
                            const p = popB[idx];
                            const n = poiB[idx];
                            const a = attrB[idx];
                            population += p;
                            poiCount += n;
                            attractionMass += a;
                            const w = p > 0 ? p : n;
                            if (w > 0) {
                                const lon = mb.west + (c + 0.5) * dLonB;
                                wsum += w;
                                latSum += lat * w;
                                lonSum += lon * w;
                            }
                        }
                    }

                    if (population <= 0 && poiCount <= 0) continue;

                    const areaKm2 = (r1 - r0) * (c1 - c0) * BASE_CELL_KM2;
                    const centroid = wsum > 0
                        ? { lat: latSum / wsum, lon: lonSum / wsum }
                        : { lat: mb.north - (r0 + 0.5) * dLatB, lon: mb.west + (c0 + 0.5) * dLonB };

                    zones.push({
                        id: `dz_${pr}_${pc}_${tier}_${sr}_${sc}`,
                        tier,
                        sizeM: ZONE_TIERS[tier].sizeM,
                        parentRow: pr,
                        parentCol: pc,
                        subRow: sr,
                        subCol: sc,
                        population,
                        poiCount,
                        attractionMass,
                        areaKm2,
                        centroid,
                        cells: { row0: r0, col0: c0, row1: r1 - 1, col1: c1 - 1 }
                    });
                    tierCounts[tier]++;
                    controlPopulation += population;
                    totalAreaKm2 += areaKm2;
                    totalPoiCount += poiCount;
                    totalAttractionMass += attractionMass;
                }
            }
        }
    }

    return {
        zones, tierCounts, controlPopulation,
        totalAreaKm2, totalPoiCount, totalAttractionMass
    };
}

function assignTiers(stats, parents, shift) {
    const { parentRows, parentCols, pop, poi, area } = parents;
    const n = parentRows * parentCols;
    const popDensity = new Float64Array(n);
    const poiDensity = new Float64Array(n);
    const popValues = [];
    const poiValues = [];

    for (let i = 0; i < n; i++) {
        const a = area[i] > 0 ? area[i] : 1;
        popDensity[i] = pop[i] / a;
        poiDensity[i] = poi[i] / a;
        if (popDensity[i] > 0) popValues.push(popDensity[i]);
        if (poiDensity[i] > 0) poiValues.push(poiDensity[i]);
    }

    const popThresholds = densityThresholds(popValues, shift);
    const poiThresholds = densityThresholds(poiValues, shift);
    const tiers = new Int8Array(n);

    for (let i = 0; i < n; i++) {
        const tp = tierForDensity(popDensity[i], popThresholds);
        const tn = tierForDensity(poiDensity[i], poiThresholds);
        tiers[i] = Math.max(0, tp, tn);
    }

    const initialCounts = [0, 0, 0, 0];
    for (let i = 0; i < n; i++) initialCounts[tiers[i]]++;

    smoothTiers(tiers, parentRows, parentCols);
    return { tiers, popThresholds, poiThresholds, initialCounts };
}

/**
 * Derive the demand zone layer from the currently loaded grids.
 * Returns { ready:false, reason } until both grids and the effective grids exist.
 * The result is cached by gridsVersion, offsets, weights and ghost scale.
 */
export function computeDemandZones({ force = false } = {}) {
    const sig = zoneSignature();
    if (!force && _cache.result && _cache.sig === sig) return _cache.result;

    const stats = aggregateBaseGrids();
    if (!stats) {
        return {
            ready: false,
            reason: 'Grids are not ready (need population, baseline and effective grids).',
            version: DEMAND_ZONE_VERSION,
            signature: sig
        };
    }

    const parents = buildParentStats(stats);
    let best = null;
    let shift = 0;
    let debug = null;

    // Candidate shifts let the same algorithm serve a different bbox or a
    // different city without a hardcoded zone count. A positive shift raises
    // the density thresholds, producing coarser zones.
    for (let attempt = 0; attempt < 8; attempt++) {
        const assigned = assignTiers(stats, parents, shift);
        const built = buildZones(assigned.tiers, stats, parents);
        const candidate = { ...built };
        debug = { shift, attempt, popThresholds: assigned.popThresholds, poiThresholds: assigned.poiThresholds, initialCounts: assigned.initialCounts };

        if (!best || Math.abs(candidate.zones.length - TARGET_MAX) < Math.abs(best.zones.length - TARGET_MAX)) {
            best = candidate;
        }

        if (candidate.zones.length <= TARGET_MAX && candidate.zones.length >= TARGET_MIN) {
            best = candidate;
            shift = 0;
            break;
        }
        if (candidate.zones.length > TARGET_MAX) {
            shift += 0.04;
        } else {
            shift -= 0.04;
        }
        if (shift > 0.2 || shift < -0.2) break;
    }

    const zones = best.zones;
    zones.sort((a, b) => a.id.localeCompare(b.id));

    const result = {
        ready: true,
        version: DEMAND_ZONE_VERSION,
        signature: sig,
        algorithm: 'parent-quantile-v1',
        targetMin: TARGET_MIN,
        targetMax: TARGET_MAX,
        budgetMet: zones.length >= TARGET_MIN && zones.length <= TARGET_MAX,
        zoneCount: zones.length,
        controlPopulation: best.controlPopulation,
        totalAreaKm2: best.totalAreaKm2,
        totalPoiCount: best.totalPoiCount,
        totalAttractionMass: best.totalAttractionMass,
        populationDensity: best.totalAreaKm2 > 0 ? best.controlPopulation / best.totalAreaKm2 : 0,
        poiDensity: best.totalAreaKm2 > 0 ? best.totalPoiCount / best.totalAreaKm2 : 0,
        attractionDensity: best.totalAreaKm2 > 0 ? best.totalAttractionMass / best.totalAreaKm2 : 0,
        tierCounts: best.tierCounts,
        parentRows: parents.parentRows,
        parentCols: parents.parentCols,
        debug,
        zones
    };

    _cache = { sig, result };
    return result;
}

export function isDemandZoneReady() {
    return !!(populationGrid && baselineGrid && effectivePopGrid && rawPoiGrid && attractionPoiGrid);
}

export function clearDemandZoneCache() {
    _cache = { sig: null, result: null };
}

// Console/dev hooks; no UI is required for the first zone-layer slice.
if (typeof window !== 'undefined') {
    window.computeDemandZones = computeDemandZones;
    window.clearDemandZoneCache = clearDemandZoneCache;
    window.isDemandZoneReady = isDemandZoneReady;
}
