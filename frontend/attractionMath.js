// attractionMath.js — the attraction formula, in one testable place.
//
// A cell's attraction for one POI category is its building units plus the
// building-unit equivalent of the non-residential ("ghost") people standing in
// it, converted at that category's own per-capita rate:
//
//     attraction_k = w_k * poi_k  +  ghost_k / scale_k
//
//     ghost_k = ghost * (w_k * poi_k) / SUM_m (w_m * poi_m)
//
// `w_k` is the category weight: how many units of building one OSM POI of that
// category represents (OSM does not distinguish a corner shop from a hypermarket,
// or a small college from a university). `scale_k` is the ghost scale: how many
// non-residential people one unit of building of that category accounts for.
// The two are different quantities and both stay free — the weight converts POI
// counts into building units, the scale converts people into building units.
//
// Ghost mass is apportioned by building units, then each category's share is
// divided by that category's own scale, so a cell that is pure offices converts
// all of its ghost mass at the office rate and a mixed cell interpolates.
// With all eight scales equal this is algebraically identical to the single
// global divisor it replaced in v6 — that equivalence is the migration gate and
// is asserted in Tier 1.
//
// Why a separate module: the same arithmetic also lives in gridworker.js, which
// is deliberately a classic (non-module) worker for browser compatibility and so
// cannot import this file. The Tier 1 golden check is what pins the two copies
// together; this module is what makes the per-category behaviour unit-testable
// without recomputing a 5.6M-cell grid. Change one copy, change the other, and
// keep the parenthesisation identical or the two paths stop agreeing bit-for-bit.

// Local branch: the cell has POI weight of its own. `weightedK` is w_k * poi_k,
// `weightedTotal` is the cell's total weighted POI mass.
export function localAttraction(weightedK, weightedTotal, ghost, scaleK) {
    return weightedK + (ghost / scaleK) * (weightedK / weightedTotal);
}

// Neighbour branch: the cell has no POI weight of its own, so the ghost mass
// follows the weighted mix of the surrounding 3x3 block.
export function neighbourAttraction(ghost, scaleK, neighbourSumK, neighbourTotal) {
    return (ghost / scaleK) * (neighbourSumK / neighbourTotal);
}
